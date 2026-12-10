import * as vscode from "vscode";
import { ChatSession } from "./chatSession";
import {
  ConfigurationService,
  type ConfigurationData,
} from "../services/configurationService";
import { FileService } from "../services/fileService";
import { SessionService } from "../services/sessionService";
import { PluginService } from "../services/pluginService";
import { IdeContextService } from "../services/ideContextService";
import type {
  AccountCredential,
  IdeContextProvider,
} from "wave-webview-fixtures";
import type { StdioClient } from "../stdio/stdioClient";
import type {
  Scope,
  PermissionMode,
  PermissionDecision,
  RemoteControlSnapshot,
  ConfiguredModel,
  BtwHistoryTurn,
  ModPanelEventPayload,
  ModPaneViewPayload,
  TranscriptOutlineEntry,
} from "wave-agent-sdk/host";
import {
  PLUGIN_CHANGE_PENDING_MESSAGE,
  PLUGIN_RELOADED_MESSAGE,
  describeUserPreferencePatch,
  isBlockedExecutablePath,
} from "wave-agent-sdk/host";
import {
  clearStartupStageText,
  peekStartupStageText,
} from "../stdio/startupStage";

/**
 * 插件变更提示里的显示名：优先用 RPC 回包里的 name（install/update 返回
 * InstalledPlugin），否则从 `<name>@<marketplace>` 形式的 pluginId 取名称段
 * （该形式由 agentBridge 的 listPlugins 唯一构造）。卸载/更换作用域没有回包名
 * 可用，走 id 兜底。
 */
function pluginName(pluginId: string, result?: unknown): string {
  const name = (result as { name?: string } | undefined)?.name;
  return name ?? pluginId.split("@")[0];
}

export interface MessageHandlerContext {
  getChatSession: (
    viewType: "sidebar" | "tab" | "window",
    windowId?: string,
  ) => ChatSession;
  postMessage: (
    message: unknown,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) => void;
  initializeAgent: (
    viewType: "sidebar" | "tab" | "window",
    windowId?: string,
    restoreSessionId?: string,
  ) => Promise<void>;
  listSessions: (
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) => Promise<void>;
  /** 重建所有会话的 agent（登录登出后让 SSO 配置生效；插件变更不再走重建）。 */
  updateAllSessionsConfig: () => void;
  getVersion: () => string;
  /** Opens (or refreshes) the plan-preview panel for a session (claudePlanPreview
   *  equivalent) with the given plan markdown content. */
  openPlanPreview: (key: string, content: string) => void;
  /** Opens (or focuses) the editor-area settings tab (wave.openSettings).
   *  nav 可选（"subagents" | "skills"），/agents、/skills 斜杠命令经
   *  openSettings message 透传，host 随 settingsState 下发到设置页选中选项卡。 */
  openSettings: (nav?: string) => void | Promise<void>;
  /** Posts a message to the editor-area settings tab webview. */
  postSettingsMessage: (message: unknown) => void;
  /** Closes the editor-area settings tab (webview "closeSettings" message). */
  closeSettings: () => void;
}

/**
 * What the CLI answers `getAgentsContent` with (settings-page memory editor).
 * The host forwards every field verbatim: `hash` drives the editor's
 * concurrency check, `exists`/`readable` are what let it tell "file missing" and
 * "read failed" apart from "file is empty" (spec memory-management 场景 8/10).
 */
interface AgentsContentReadResult {
  content?: string;
  path?: string;
  exists?: boolean;
  readable?: boolean;
  hash?: string | null;
  error?: string;
}

/** What the CLI answers `setAgentsContent` with: `ok` plus, on refusal,
 *  `conflict` (the disk copy no longer matches the hash we read) and a reason. */
interface AgentsContentWriteResult {
  ok?: boolean;
  conflict?: boolean;
  error?: string;
}

export class MessageHandler {
  private configService: ConfigurationService;
  private fileService: FileService;
  private sessionService: SessionService;
  private pluginService: PluginService;
  private utilityClient: StdioClient;
  private context: MessageHandlerContext;
  /** IDE 上下文（@终端 / @问题）读取：只在插件端成立，见 spec
   *  ui/ide-context-mentions.md。 */
  private ideContextService = new IdeContextService();

  constructor(
    configService: ConfigurationService,
    fileService: FileService,
    sessionService: SessionService,
    pluginService: PluginService,
    utilityClient: StdioClient,
    context: MessageHandlerContext,
  ) {
    this.configService = configService;
    this.fileService = fileService;
    this.sessionService = sessionService;
    this.pluginService = pluginService;
    this.utilityClient = utilityClient;
    this.context = context;
  }

  public async handleMessage(
    message: unknown,
    viewType: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const msg = message as Record<string, unknown>;
    switch (msg.command as string) {
      case "sendMessage":
        await this.sendMessageToAgent(
          msg.text as string,
          msg.images as Array<{ data: string; mediaType: string }>,
          msg.force as boolean,
          viewType,
          windowId,
        );
        break;
      case "clearChat":
        await this.clearChat(viewType, windowId);
        break;
      case "compact":
        await this.compactChat(
          msg.customInstructions as string | undefined,
          viewType,
          windowId,
        );
        break;
      case "reloadPlugins":
        await this.reloadPlugins();
        break;
      case "abortMessage":
        await this.abortMessage(viewType, windowId);
        break;
      case "remoteControl":
        await this.handleRemoteControl(
          msg.action as string,
          msg.name as string | undefined,
          msg.requestId as string,
          viewType,
          windowId,
        );
        break;
      case "listSessions":
        await this.context.listSessions(viewType, windowId);
        break;
      case "restoreSession":
        await this.restoreSession(msg.sessionId as string, viewType, windowId);
        break;
      case "renameSession":
        await this.renameSession(
          msg.sessionId as string,
          msg.title as string,
          msg.requestId as string,
          viewType,
          windowId,
        );
        break;
      case "requestIdeContext":
        await this.handleIdeContextRequest(
          Array.isArray(msg.providers) ? (msg.providers as string[]) : [],
          msg.requestId as string,
          viewType,
          windowId,
        );
        break;
      case "requestFileSuggestions":
        await this.handleFileSuggestionsRequest(
          msg.filterText as string,
          msg.requestId as string,
          viewType,
          windowId,
        );
        break;
      case "requestSlashCommands":
        await this.handleSlashCommandsRequest(
          msg.filterText as string,
          viewType,
          windowId,
        );
        break;
      case "planCommand":
        await this.handlePlanCommand(
          msg.args as string | undefined,
          viewType,
          windowId,
        );
        break;
      case "confirmationResponse":
        await this.handleConfirmationResponse(
          msg.confirmationId as string,
          msg.approved as boolean,
          msg.decision,
          viewType,
          windowId,
        );
        break;
      case "openSettings":
        await this.context.openSettings(
          (msg as { nav?: string }).nav as string | undefined,
        );
        break;
      case "getConfiguration":
        await this.handleGetConfiguration(viewType, windowId);
        break;
      case "updateConfiguration":
        await this.handleUpdateConfiguration(
          msg.configurationData,
          viewType,
          windowId,
        );
        await this.handleGetConfiguration(viewType, windowId);
        break;
      case "uploadFilesToArtifacts":
        await this.handleUploadFilesToArtifacts(
          msg.files as Array<{ name: string; data: ArrayBuffer }>,
          viewType,
          windowId,
        );
        break;
      case "showError":
        vscode.window.showErrorMessage(msg.message as string);
        break;
      case "webviewReady":
        await this.handleWebviewReady(viewType, windowId);
        break;
      case "updateInputContent":
        this.handleUpdateInputContent(
          msg.content as string,
          viewType,
          windowId,
        );
        break;
      case "setPermissionMode":
        await this.handleSetPermissionMode(
          msg.mode as string,
          viewType,
          windowId,
        );
        break;
      case "deleteQueuedMessage":
        await this.handleDeleteQueuedMessage(
          msg.index as number,
          viewType,
          windowId,
        );
        break;
      case "updateQueuedMessage":
        await this.handleUpdateQueuedMessage(
          msg.id as string,
          msg.text as string,
          msg.images as Array<{ path: string; mimeType: string }> | undefined,
          viewType,
          windowId,
        );
        break;
      case "deleteQueuedMessageById":
        await this.handleDeleteQueuedMessageById(
          msg.id as string,
          viewType,
          windowId,
        );
        break;
      case "getProjectSettings":
        await this.handleGetProjectSettings(viewType, windowId);
        break;
      case "setBuiltinPluginEnabled":
        await this.handleSetBuiltinPluginEnabled(
          msg.pluginId as string,
          msg.enabled as boolean,
          msg.scope as string,
          viewType,
          windowId,
        );
        break;
      case "openFile":
        await this.handleOpenFile(
          msg.path as string,
          msg.startLine as number,
          msg.endLine as number,
        );
        break;
      case "previewImage":
        await this.handlePreviewImage(msg.path as string);
        break;
      case "openExternal":
        await this.handleOpenExternal(msg.url as string);
        break;
      case "rewindToMessage":
        await this.handleRewindToMessage(
          msg.messageId as string,
          msg.requestId as string | undefined,
          viewType,
          windowId,
        );
        break;
      case "forkSession":
        await this.handleForkSession(
          // 不带切点 = 输入框里的 `/branch`（整段复制）；带了就是消息上那颗
          // Fork（复制到该条所在轮的末尾）。
          msg.messageId as string | undefined,
          msg.requestId as string | undefined,
          viewType,
          windowId,
        );
        break;
      case "loadEarlierMessages": {
        // 上翻取更早（spec ui/message-rendering-system.md「首屏一页，上翻按需取更
        // 早」）：SDK 从转录读一页，宿主原样转回去，自己一个字段都不留。
        const before = msg.before as string;
        const limit = msg.limit as number | undefined;
        const requestId = msg.requestId as string;
        const page = await this.context
          .getChatSession(viewType || "tab", windowId)
          .getEarlierPage(before, limit);
        this.context.postMessage(
          {
            command: "earlierMessages",
            requestId,
            messages: page.messages,
            hasMore: page.hasMore,
            ...(page.anchorLost ? { anchorLost: true } : {}),
            ...(page.truncated ? { truncated: true } : {}),
          },
          viewType,
          windowId,
        );
        break;
      }

      case "getTranscriptOutline": {
        // 会话消息大纲的索引（spec ui/transcript-outline.md 场景 16）：整份转录
        // 里每条带文本用户消息的 id 与文本首段。失败给空数组——页面会退回到
        // 「只列已加载的消息」（场景 20），比让大纲整个消失好。
        const requestId = msg.requestId as string;
        let items: TranscriptOutlineEntry[] = [];
        try {
          items = await this.context
            .getChatSession(viewType || "tab", windowId)
            .getTranscriptOutline();
        } catch (error) {
          console.warn("[Wave] 取会话消息大纲失败:", error);
        }
        this.context.postMessage(
          { command: "transcriptOutline", requestId, items },
          viewType,
          windowId,
        );
        break;
      }
      case "loadMessagePage": {
        // 大纲点了一条还没加载的刻度（场景 17）：从锚点往后取一页，锚点含在内。
        // 不带 `from` = 尾页（「回到最新一页」，场景 18）。
        const from = msg.from as string | undefined;
        const requestId = msg.requestId as string;
        const page = await this.context
          .getChatSession(viewType || "tab", windowId)
          .getMessagePageFrom(from);
        this.context.postMessage(
          {
            command: "messagePage",
            requestId,
            ...(from === undefined ? {} : { from }),
            messages: page.messages,
            hasMore: page.hasMore,
            hasLater: page.hasLater,
            ...(page.anchorLost ? { anchorLost: true } : {}),
            ...(page.truncated ? { truncated: true } : {}),
          },
          viewType,
          windowId,
        );
        break;
      }

      case "listRewindCheckpoints":
        await this.handleListRewindCheckpoints(viewType, windowId);
        break;
      case "getConfiguredModels":
        await this.handleGetConfiguredModels(viewType, windowId);
        break;
      case "setModel":
        await this.handleSetModel(msg.model as string, viewType, windowId);
        break;
      case "askBtw":
        await this.handleAskBtw(
          msg.question as string,
          msg.requestId as string | undefined,
          msg.history as BtwHistoryTurn[] | undefined,
          viewType,
          windowId,
          msg.segmentId as string | undefined,
        );
        break;

      // 关闭一段侧聊（spec commands/btw-command.md「侧聊分段与上下文冻结」场景
      // 6）：引擎侧释放该段冻结的父对话前缀、中止仍在途的那一轮。没有回执——界面
      // 已经丢弃了这段，迟到的回包按 requestId 找不到归属自然丢弃。
      case "closeBtw":
        await this.context
          .getChatSession(viewType || "tab", windowId)
          .closeBtw(msg.segmentId as string);
        break;
      case "requestHistory":
        await this.handleRequestHistory(
          msg.requestId as string,
          viewType,
          windowId,
        );
        break;
      case "searchHistory":
        await this.handleSearchHistory(
          msg.query as string,
          msg.requestId as string,
          viewType,
          windowId,
        );
        break;
      case "getAuthStatus":
        await this.handleGetAuthStatus(viewType, windowId);
        break;
      case "login":
        await this.handleLogin(viewType, windowId);
        break;
      case "logout":
        await this.handleLogout(viewType, windowId);
        break;
      case "getAgentsContent":
        await this.handleGetAgentsContent(
          msg.scope as "user" | "project" | "local",
          msg.workdir as string | undefined,
          viewType,
          windowId,
        );
        break;
      case "setAgentsContent":
        await this.handleSetAgentsContent(
          msg.scope as "user" | "project" | "local",
          msg.content as string,
          msg.workdir as string | undefined,
          // 三态：字符串 / `null`（编辑时文件不存在）/ 属性缺失（不校验）。
          msg.expectedHash as string | null | undefined,
          viewType,
          windowId,
        );
        break;
      case "getStatus":
        await this.handleGetStatus(viewType, windowId);
        break;
      case "getContextBreakdown":
        await this.handleGetContextBreakdown(
          msg.requestId as string,
          viewType,
          windowId,
        );
        break;
      case "getMcpServers":
        await this.handleGetMcpServers(viewType, windowId);
        break;
      case "getMcpConfigPaths":
        await this.handleGetMcpConfigPaths(viewType, windowId);
        break;
      case "removeMcpServer":
        await this.handleRemoveMcpServer(
          msg.scope as "user" | "project",
          msg.serverName as string,
          viewType,
          windowId,
        );
        break;
      case "deleteSkill":
        await this.handleDeleteSkill(msg.name as string, viewType, windowId);
        break;
      case "deleteSubagent":
        await this.handleDeleteSubagent(msg.name as string, viewType, windowId);
        break;
      case "getHooksByScope":
        await this.handleGetHooksByScope(
          msg.scope as "user" | "project" | "plugin",
          viewType,
          windowId,
        );
        break;
      case "deleteHook":
        await this.handleDeleteHook(
          msg.scope as "user" | "project",
          msg.hookName as string,
          viewType,
          windowId,
        );
        break;
      case "getSubagentConfigurations":
        await this.handleGetSubagentConfigurations(viewType, windowId);
        break;
      case "getSkillMetadata":
        await this.handleGetSkillMetadata(viewType, windowId);
        break;
      case "connectMcpServer":
        await this.handleConnectMcpServer(
          msg.serverName as string,
          viewType,
          windowId,
        );
        break;
      case "disconnectMcpServer":
        await this.handleDisconnectMcpServer(
          msg.serverName as string,
          viewType,
          windowId,
        );
        break;
      // 授权交互（spec ecosystem/mcp.md「远程 MCP 服务器的 OAuth 授权」场景 28）：
      // 粘贴回调、重新授权、清除授权。started 在本端，所以必须落到本端会话的
      // agent 上（回调端口属于它），不能另起一个 McpOAuthService。
      case "mcpCompleteAuth":
        await this.handleCompleteMcpAuthorization(
          msg.serverName as string,
          msg.value as string,
          viewType,
          windowId,
        );
        break;
      case "mcpReauthorize":
        await this.handleReauthorizeMcpServer(
          msg.serverName as string,
          viewType,
          windowId,
        );
        break;
      case "mcpClearAuth":
        await this.handleClearMcpAuthorization(
          msg.serverName as string,
          viewType,
          windowId,
        );
        break;
      case "getBackgroundTaskOutput": {
        const session = this.context.getChatSession(
          viewType || "tab",
          windowId,
        );
        const taskId = msg.taskId as string;
        const output = await session.getBackgroundTaskOutput(taskId);
        this.context.postMessage(
          { command: "backgroundTaskOutput", taskId, output },
          viewType,
          windowId,
        );
        break;
      }
      case "stopBackgroundTask": {
        const session = this.context.getChatSession(
          viewType || "tab",
          windowId,
        );
        const taskId = msg.taskId as string;
        const success = await session.stopBackgroundTask(taskId);
        this.context.postMessage(
          { command: "backgroundTaskStopped", taskId, success },
          viewType,
          windowId,
        );
        break;
      }
      case "backgroundCurrentTask": {
        const session = this.context.getChatSession(
          viewType || "tab",
          windowId,
        );
        await session.backgroundCurrentTask();
        break;
      }
      case "getWorkflowRuns": {
        const session = this.context.getChatSession(
          viewType || "tab",
          windowId,
        );
        const runs = await session.getWorkflowRuns();
        this.context.postMessage(
          { command: "workflowRunsResponse", runs },
          viewType,
          windowId,
        );
        break;
      }
      case "getWorkflowAgentActivity": {
        const session = this.context.getChatSession(
          viewType || "tab",
          windowId,
        );
        const runId = msg.runId as string;
        const agentIndex = msg.agentIndex as number;
        const activity = await session.getWorkflowAgentActivity(
          runId,
          agentIndex,
        );
        this.context.postMessage(
          {
            command: "workflowAgentActivity",
            requestId: msg.requestId as string,
            runId,
            agentIndex,
            activity,
          },
          viewType,
          windowId,
        );
        break;
      }
      // ── 插件 mod（spec ecosystem/plugin-mods.md「在 IDE 插件里画」）──────
      // 与桌面端同一套协议，消息名也共用（`desktopMod*` 是历史命名，webview 只认
      // 语义不认宿主）。差别只有一处：这里没有 pane id —— 一个插件端 webview 就是
      // 一条会话，`postMessage` 已经按视图投递。
      case "modPanelRender": {
        const session = this.context.getChatSession(
          viewType || "tab",
          windowId,
        );
        // `placement` / `isFullscreen` 是「这一端把它摆在哪」，`columns` /
        // `rows` / `bodyColumns` 是 webview 现量出来的字符宽高（spec「`ui.render`
        // 的 `e.props`」）：全部原样转交，引擎不再自己猜这一端多大。
        const payload = msg.payload as
          | {
              modId?: string;
              paneId?: string;
              placement?: "dock" | "inline";
              isFullscreen?: boolean;
              columns?: number;
              rows?: number;
              bodyColumns?: number;
            }
          | undefined;
        if (payload?.modId && payload.paneId) {
          const result = await session.renderModPanel(
            payload.modId,
            payload.paneId,
            {
              placement: payload.placement,
              isFullscreen: payload.isFullscreen,
              columns: payload.columns,
              rows: payload.rows,
              bodyColumns: payload.bodyColumns,
            },
          );
          if (result) {
            this.context.postMessage(
              {
                command: "desktopModPanelRender",
                // 归属键与 webview 的 tab id 同一套写法（`mod:<modId>:<paneId>`）：
                // 晚到的旧回包只能落回它自己的 tab。
                tabId: `mod:${payload.modId}:${payload.paneId}`,
                revision: result.revision,
                tree: result.tree,
                error: result.error,
              },
              viewType,
              windowId,
            );
          }
        }
        break;
      }
      case "modBandRender": {
        const session = this.context.getChatSession(
          viewType || "tab",
          windowId,
        );
        // 带与面板同一条口径：webview 量到的字符宽高原样转交（缺的就缺着，
        // 引擎按缺省值处理）。
        const metrics = (msg.payload ?? {}) as {
          columns?: number;
          rows?: number;
          bodyColumns?: number;
          isFullscreen?: boolean;
        };
        const bands = await session.renderModBand(metrics);
        this.context.postMessage(
          { command: "desktopModBand", bands },
          viewType,
          windowId,
        );
        break;
      }
      // 输入框那行提示（spec「`PromptHint`：输入框那行提示」）：与带同一条拉取
      // 链路，回包只有一句文本（空串 = 没有 mod 说话）。
      case "modPromptHintRender": {
        const session = this.context.getChatSession(
          viewType || "tab",
          windowId,
        );
        const payload = (msg.payload ?? {}) as {
          isDraft?: boolean;
          isWorking?: boolean;
          columns?: number;
          rows?: number;
          bodyColumns?: number;
          isFullscreen?: boolean;
        };
        const text = await session.renderModPromptHint(
          {
            isDraft: payload.isDraft === true,
            isWorking: payload.isWorking === true,
          },
          {
            columns: payload.columns,
            rows: payload.rows,
            bodyColumns: payload.bodyColumns,
            isFullscreen: payload.isFullscreen,
          },
        );
        this.context.postMessage(
          // 归属键原样带回：草稿态连着来回时两笔请求会在途，webview 只认最新。
          { command: "desktopModPromptHint", requestId: msg.requestId, text },
          viewType,
          windowId,
        );
        break;
      }
      // 输入框里的建议与焦点（spec ecosystem/plugin-mods.md）：mod 能看见「用户
      // 正在输入框里做什么」的三条通道，这是 VS Code 端的第一批。
      //
      // `modPromptEdit` 与另外两条方向相反——宿主先说话，答案是插件改写后的草
      // 稿。任何情况下都必须回包：不回就等于让这次按键一直等着回执。没有 agent
      // （初始化中/已销毁）或 RPC 失败时回原样，等于「这次编辑没被改写」，界面
      // 按本地结果继续。
      case "modPromptEdit": {
        const requestId = msg.requestId as string | undefined;
        const text = typeof msg.text === "string" ? msg.text : "";
        // 偏移缺省按「插在末尾」算，与 CLI 侧同一套降级。
        const atEnd = text.length;
        let answer = {
          text,
          cursor: typeof msg.cursor === "number" ? msg.cursor : 0,
        };
        try {
          const rewritten = await this.context
            .getChatSession(viewType || "tab", windowId)
            .dispatchPromptEdit({
              key: msg.key,
              text,
              cursor: typeof msg.cursor === "number" ? msg.cursor : atEnd,
              start: typeof msg.start === "number" ? msg.start : atEnd,
              end: typeof msg.end === "number" ? msg.end : atEnd,
              inputText: typeof msg.inputText === "string" ? msg.inputText : "",
            });
          if (rewritten) answer = rewritten;
        } catch (error) {
          console.error(`mod 改写输入框失败（${viewType}）:`, error);
        }
        this.context.postMessage(
          {
            command: "modPromptEditResult",
            ...(requestId ? { requestId } : {}),
            ...answer,
          },
          viewType,
          windowId,
        );
        break;
      }
      case "modPanelEvent": {
        const session = this.context.getChatSession(
          viewType || "tab",
          windowId,
        );
        const payload = msg.payload as
          | { modId?: string; paneId?: string; key?: string; kind?: string }
          | undefined;
        if (payload?.modId && payload.paneId) {
          await session.sendModPanelEvent(payload as ModPanelEventPayload);
        }
        break;
      }
      case "modPaneView": {
        const session = this.context.getChatSession(
          viewType || "tab",
          windowId,
        );
        const payload = msg.payload as ModPaneViewPayload | undefined;
        if (payload) {
          await session.setModPaneView(payload);
        }
        break;
      }
      case "modPromptFillResult": {
        const session = this.context.getChatSession(
          viewType || "tab",
          windowId,
        );
        const requestId = msg.requestId as string | undefined;
        if (typeof requestId === "string") {
          await session.resolveModPromptFill(requestId, msg.filled === true);
        }
        break;
      }
      case "modPromptReadResult": {
        const session = this.context.getChatSession(
          viewType || "tab",
          windowId,
        );
        const requestId = msg.requestId as string | undefined;
        if (typeof requestId === "string") {
          await session.resolveModPromptRead(
            requestId,
            typeof msg.text === "string" ? msg.text : "",
            typeof msg.cursor === "number" ? msg.cursor : 0,
          );
        }
        break;
      }
      case "modCopyResult": {
        const session = this.context.getChatSession(
          viewType || "tab",
          windowId,
        );
        const requestId = msg.requestId as string | undefined;
        if (typeof requestId === "string") {
          await session.resolveModCopy(
            requestId,
            msg.isCopied === true,
            typeof msg.reason === "string" ? msg.reason : undefined,
          );
        }
        break;
      }
      // 建议摆没摆上的回执：只把在等回执的那个 mod 放行，没有回包（mod 那边超
      // 时也会按 `{ isShown: false }` 收尾，会话已经不认这个 requestId 时空操作）。
      case "modPromptSuggestResult": {
        const requestId =
          typeof msg.requestId === "string" ? msg.requestId : "";
        if (requestId) {
          await this.context
            .getChatSession(viewType || "tab", windowId)
            .resolveModPromptSuggest(requestId, msg.isShown === true);
        }
        break;
      }
    }
  }

  /**
   * Routes messages from the standalone editor-area settings tab (see
   * WebviewManager.getOrCreateSettingsPanel). The settings panel is independent
   * of any chat session — configuration + AGENTS.md RPCs are served by the
   * shared configService/utilityClient and responses are posted back to the
   * settings panel itself (never the chat webviews).
   */
  public async handleSettingsMessage(message: unknown) {
    const msg = message as Record<string, unknown>;
    switch (msg.command as string) {
      case "requestIdeContext":
        // 设置页没有输入框、也不会 @ IDE 上下文；注册只为命令审计要求的四路由
        // 齐备，回包按「不支持」处理（spec ui/ide-context-mentions.md 平台边界）。
        this.context.postSettingsMessage({
          command: "ideContextResponse",
          requestId: msg.requestId,
          results: [],
        });
        break;
      case "getConfiguration":
        await this.handleSettingsGetConfiguration();
        break;
      case "updateConfiguration":
        await this.handleSettingsUpdateConfiguration(msg.configurationData);
        break;
      case "getAgentsContent":
        await this.handleSettingsGetAgentsContent(
          msg.scope as "user" | "project" | "local",
          msg.workdir as string | undefined,
        );
        break;
      case "setAgentsContent":
        await this.handleSettingsSetAgentsContent(
          msg.scope as "user" | "project" | "local",
          msg.content as string,
          msg.workdir as string | undefined,
          // 三态：字符串 / `null`（编辑时文件不存在）/ 属性缺失（不校验）。
          msg.expectedHash as string | null | undefined,
        );
        break;
      case "getProjectSettings":
        // 项目设置视图（内置插件 SDD 开关）：读取项目 .wave/settings.json 合并
        // 后的 enabledPlugins。chat 路由 handleMessage 也有同名命令，但设置页在
        // 独立 settings tab（settings-preview-entry）里渲染，必须走本路由并把
        // 回包发给设置面板本身（postSettingsMessage）——漏掉时 webview 的
        // projectSettings 恒为 undefined，SDD 开关被 !projectSettings 永久禁用。
        await this.handleSettingsGetProjectSettings();
        break;
      case "setBuiltinPluginEnabled":
        await this.handleSettingsSetBuiltinPluginEnabled(
          msg.pluginId as string,
          msg.enabled as boolean,
          msg.scope as string,
        );
        break;
      case "getConfiguredModels":
        // 设置页「补全模型」下拉的候选清单（与对话模型同源）。chat 路由也有同名
        // case，但设置页在独立 settings tab（settings-preview-entry）里渲染，回包
        // 必须发给设置面板本身（postSettingsMessage）——漏掉时下拉只剩「未设置」
        // 一项（script audit-webview-commands 会拦下这种漏注册）。
        await this.handleSettingsGetConfiguredModels();
        break;
      case "remoteControl":
        // 设置页「通用 → 远程控制」项（2026-10-17 从独立弹层搬进设置页）。
        // 设置 tab 是**独立于任何会话**的（见本方法头注），但远程控制本身就是
        // **进程级**的：`remoteControl*` 在 agentBridge 里由 daemon 的控制器应答、
        // 不看 sessionId，而设置 tab 的 utilityClient 与聊天会话共用同一个
        // `wave --stdio` 子进程（chatProvider 把 sharedClient 同时交给两者）。所以
        // 这里直接问那个子进程即可，语义与聊天路由的 handleRemoteControl 一致；
        // 回包照例发给设置面板本身。漏注册会让「开启/断开」点了没反应（
        // script audit-webview-commands 会拦下）。
        await this.handleSettingsRemoteControl(
          msg.action as string,
          msg.name as string | undefined,
          msg.requestId as string,
        );
        break;
      case "openExternal":
        // 设置页里的「在浏览器打开」（远程控制的页面地址）——与聊天路由同一个
        // 实现，只是入口在设置 tab 里。
        await this.handleOpenExternal(msg.url as string);
        break;
      // 插件市场（设置页「AI 与扩展 → 插件市场」视图）：命令与回包都走设置
      // 面板路由——插件市场只在设置页渲染（PluginDialog 已删除，/plugin 变为
      // 唤起设置页该选项卡），聊天路由不再注册这批命令。
      case "listPlugins":
        await this.handleSettingsListPlugins();
        break;
      case "listMarketplaces":
        await this.handleSettingsListMarketplaces();
        break;
      case "refreshMarketplaces":
        await this.handleSettingsRefreshMarketplaces();
        break;
      case "installPlugin":
        await this.applyPluginChange(
          () =>
            this.pluginService.installPlugin(
              msg.pluginId as string,
              msg.scope as Scope,
            ),
          "安装插件失败",
          (result) =>
            `已安装「${pluginName(msg.pluginId as string, result)}」（作用域：${
              (msg.scope as Scope | undefined) ?? "user"
            }）`,
        );
        break;
      // 启停（spec ecosystem/plugin A-025）：只写当前作用域那一层的 enabledPlugins，
      // 不动安装记录——「关掉」与「卸载」是两个动作。成功后刷新列表**只**给一句
      // 「待应用」提示，不给结果文案（与桌面端口径一致：原型未定义启停的结果文案）。
      case "enablePlugin":
        await this.handleSettingsPluginToggle(
          msg.pluginId as string,
          msg.scope as Scope | undefined,
          true,
        );
        break;
      case "disablePlugin":
        await this.handleSettingsPluginToggle(
          msg.pluginId as string,
          msg.scope as Scope | undefined,
          false,
        );
        break;
      case "uninstallPlugin":
        await this.applyPluginChange(
          () =>
            this.pluginService.uninstallPlugin(
              msg.pluginId as string,
              msg.scope as Scope | undefined,
            ),
          "卸载插件失败",
          () => `已卸载「${pluginName(msg.pluginId as string)}」`,
        );
        break;
      case "updatePlugin":
        await this.applyPluginChange(
          () => this.pluginService.updatePlugin(msg.pluginId as string),
          "更新插件失败",
          (result) => {
            const name = pluginName(msg.pluginId as string, result);
            const version = (result as { version?: string } | undefined)
              ?.version;
            return version
              ? `已更新「${name}」至 v${version}`
              : `已更新「${name}」`;
          },
        );
        break;
      case "setPluginScope":
        await this.applyPluginChange(
          () =>
            this.pluginService.setPluginScope(
              msg.pluginId as string,
              msg.scope as Scope,
            ),
          "更换安装作用域失败",
          (result) =>
            `已更新「${pluginName(msg.pluginId as string, result)}」的作用域：${
              (msg.scope as Scope | undefined) ?? "user"
            }`,
        );
        break;
      case "addMarketplace":
        await this.applyMarketplaceChange(
          () => this.pluginService.addMarketplace(msg.input as string),
          "添加市场失败",
          (result) =>
            `已添加市场「${(result as { name?: string } | undefined)?.name ?? ""}」`,
        );
        break;
      case "removeMarketplace":
        await this.applyMarketplaceChange(
          () => this.pluginService.removeMarketplace(msg.name as string),
          "移除市场失败",
          () => `已移除市场「${String(msg.name ?? "")}」`,
        );
        break;
      case "updateMarketplace":
        await this.handleSettingsUpdateMarketplace(
          msg.name as string | undefined,
        );
        break;
      case "selectPluginMarketFolder":
        await this.handleSettingsSelectPluginMarketFolder(
          msg.requestId as string,
        );
        break;
      case "getHooksConfig":
        await this.handleSettingsGetHooksConfig(
          msg.scope as "user" | "project" | undefined,
          msg.workdir as string | undefined,
        );
        break;
      case "getMcpConfig":
        await this.handleSettingsGetMcpConfig(
          msg.scope as "user" | "project" | undefined,
          msg.workdir as string | undefined,
        );
        break;
      case "closeSettings":
        this.context.closeSettings();
        break;
      case "getSubagentConfigurations":
        await this.handleSettingsGetSubagentConfigurations();
        break;
      case "getSkillMetadata":
        await this.handleSettingsGetSkillMetadata();
        break;
      case "deleteSkill":
        await this.handleSettingsDeleteSkill(msg.name as string);
        break;
      case "deleteSubagent":
        await this.handleSettingsDeleteSubagent(msg.name as string);
        break;
      case "getHooksByScope":
        await this.handleSettingsGetHooksByScope(
          msg.scope as "user" | "project" | "plugin",
        );
        break;
      case "deleteHook":
        await this.handleSettingsDeleteHook(
          msg.scope as "user" | "project",
          msg.hookName as string,
        );
        break;
      case "getMcpServers":
        await this.handleSettingsGetMcpServers();
        break;
      case "getMcpConfigPaths":
        await this.handleSettingsGetMcpConfigPaths();
        break;
      case "connectMcpServer":
        await this.handleSettingsConnectMcpServer(msg.serverName as string);
        break;
      case "disconnectMcpServer":
        await this.handleSettingsDisconnectMcpServer(msg.serverName as string);
        break;
      case "mcpCompleteAuth":
        await this.handleSettingsCompleteMcpAuthorization(
          msg.serverName as string,
          msg.value as string,
        );
        break;
      case "mcpReauthorize":
        await this.handleSettingsReauthorizeMcpServer(msg.serverName as string);
        break;
      case "mcpClearAuth":
        await this.handleSettingsClearMcpAuthorization(
          msg.serverName as string,
        );
        break;
      case "removeMcpServer":
        await this.handleSettingsRemoveMcpServer(
          msg.scope as "user" | "project",
          msg.serverName as string,
        );
        break;
      case "openFile":
        await this.handleOpenFile(
          msg.path as string,
          msg.startLine as number,
          msg.endLine as number,
        );
        break;
      case "prefillPrompt":
        // 设置页「新建/编辑」预填提示词 → 关闭设置 tab 后转发给聊天 webview，
        // ChatApp 收到后 loadDraft（spec：AI 对话框在当前会话继续）。
        this.context.closeSettings();
        this.context.postMessage({
          command: "prefillPrompt",
          prompt: msg.prompt as string,
        });
        break;
    }
  }

  private async handleSettingsGetConfiguration(): Promise<void> {
    try {
      const config = await this.configService.loadConfiguration();
      this.context.postSettingsMessage({
        command: "configurationResponse",
        configurationData: config,
      });
    } catch (error) {
      console.error("Failed to get settings configuration:", error);
      this.context.postSettingsMessage({
        command: "configurationError",
        error: "Failed to load configuration: " + error,
      });
    }
  }

  private async handleSettingsUpdateConfiguration(
    configData: unknown,
  ): Promise<void> {
    try {
      await this.configService.saveConfiguration(
        configData as Partial<ConfigurationData>,
      );
      const config = await this.configService.loadConfiguration();
      // 用户偏好写入用户级 settings.json，由 SDK 实时重载在**下一轮对话**生效；
      // 保存不重建会话（spec agent-config「设置实时重载」/「配置变更的构造期
      // 副作用与重建」场景 1–2）：回执与界面刷新不等待任何重建。
      // 成功**不弹提示**（spec「设置页反馈语义」）：即时提交下控件的新状态就是
      // 回执，逐次弹「保存成功」只会淹掉失败提示。configurationResponse 仍回发
      // 以刷新设置页展示值。
      this.context.postSettingsMessage({ command: "configurationUpdated" });
      this.context.postSettingsMessage({
        command: "configurationResponse",
        configurationData: config,
      });
      // 已打开的聊天 webview 也要跟着变（spec ui/focus-view.md 场景 1：改完
      // 「不需要刷新」）。聚焦视图的持久默认 `viewMode` 由 configurationData
      // 承载，而设置页是**独立的 settings tab**——只回发它的话，聊天视图要等
      // 下一次快照才换档。与 chat 路由的 handleUpdateConfiguration 同口径：把
      // 刚读到的整份配置广播给聊天面板（webview 的 reducer 整份替换，只发单项
      // 会把其余偏好一起抹掉）。
      this.context.postMessage({
        command: "configurationResponse",
        configurationData: config,
      });
    } catch (error) {
      console.error("Failed to save settings configuration:", error);
      const message = error instanceof Error ? error.message : String(error);
      this.reportConfigurationFailure(configData, message);
      this.context.postSettingsMessage({
        command: "configurationError",
        error: "Failed to save configuration: " + error,
      });
    }
  }

  /**
   * 用户偏好写盘失败的原生通知：**具名**（spec「设置页反馈语义」）。即时提交
   * 没有「保存」动作可回溯，光说「保存失败」用户不知道是哪一项没写进去——所以
   * 文案带键名（一次写入只含一个键）。**不给「打开设置文件」之类的 action**：
   * 失败原因是权限/磁盘/远端连接，打开那份文件帮不上忙，真正的补救是界面已经
   * 回滚到生效值（2026-11-04 拍板）。
   */
  private reportConfigurationFailure(
    configData: unknown,
    message: string,
  ): void {
    const label = describeUserPreferencePatch(
      (configData ?? {}) as Record<string, unknown>,
    );
    vscode.window.showErrorMessage(`设置未写入「${label}」：${message}`);
  }

  /**
   * AGENTS.md settings UI: fetch the user-level (~/.wave/AGENTS.md),
   * project-level (<workdir>/AGENTS.md) or personal (<workdir>/AGENTS.local.md)
   * memory file content via the stdio getAgentsContent RPC.
   *
   * The settings tab is session-independent, so it borrows the sidebar chat
   * session (getSettingsSession) — and its session id rides along on the RPC
   * envelope. That id is what makes the CLI answer through the live agent (and,
   * on save, invalidate its memory cache); without it the CLI takes the
   * no-session branch and the running session keeps injecting the old content
   * (spec memory-management 场景 3).
   */
  private async handleSettingsGetAgentsContent(
    scope: "user" | "project" | "local",
    workdir: string | undefined,
  ): Promise<void> {
    try {
      const result = (await this.utilityClient.request(
        "getAgentsContent",
        {
          scope,
          workdir,
        },
        this.getSettingsSession().agent?.sessionId,
      )) as AgentsContentReadResult;
      this.context.postSettingsMessage(this.agentsContentReply(scope, result));
    } catch (error) {
      console.error("获取 AGENTS.md 内容失败:", error);
      this.context.postSettingsMessage(
        this.agentsContentFailureReply(scope, error),
      );
    }
  }

  /** Settings page hooks read-only view: fetch scope-scoped hooks config. */
  private async handleSettingsGetHooksConfig(
    scope: "user" | "project" | undefined,
    workdir: string | undefined,
  ): Promise<void> {
    try {
      const result = (await this.utilityClient.request("getHooksConfig", {
        scope,
        workdir,
      })) as { hooks?: Record<string, unknown> };
      this.context.postSettingsMessage({
        command: "hooksConfigResponse",
        scope: scope ?? "user",
        hooks: result.hooks,
      });
    } catch (error) {
      console.error("获取钩子配置失败:", error);
      this.context.postSettingsMessage({
        command: "hooksConfigResponse",
        scope: scope ?? "user",
        hooks: undefined,
      });
    }
  }

  /** Settings page MCP read-only view: fetch scope-scoped mcp.json config. */
  private async handleSettingsGetMcpConfig(
    scope: "user" | "project" | undefined,
    workdir: string | undefined,
  ): Promise<void> {
    try {
      const result = (await this.utilityClient.request("getMcpConfig", {
        scope,
        workdir,
      })) as { mcpServers: Record<string, unknown> };
      this.context.postSettingsMessage({
        command: "mcpConfigResponse",
        scope: scope ?? "user",
        mcpServers: result.mcpServers,
      });
    } catch (error) {
      console.error("获取 MCP 配置失败:", error);
      this.context.postSettingsMessage({
        command: "mcpConfigResponse",
        scope: scope ?? "user",
        mcpServers: {},
      });
    }
  }

  /**
   * AGENTS.md settings UI: persist user/project/personal content via the stdio
   * setAgentsContent RPC (settings tab). The sidebar session's id rides along on
   * the envelope so the CLI writes through the live agent and clears its memory
   * cache — otherwise the running session keeps injecting the old content
   * (spec memory-management 场景 3).
   *
   * `expectedHash` is the concurrency token the webview read with, forwarded
   * verbatim (string / `null` for "the file did not exist back then" / omitted
   * for "don't check"), and the CLI's `conflict` verdict comes back untouched.
   */
  private async handleSettingsSetAgentsContent(
    scope: "user" | "project" | "local",
    content: string,
    workdir: string | undefined,
    expectedHash?: string | null,
  ): Promise<void> {
    try {
      const result = (await this.utilityClient.request(
        "setAgentsContent",
        {
          scope,
          content,
          workdir,
          ...(expectedHash !== undefined ? { expectedHash } : {}),
        },
        this.getSettingsSession().agent?.sessionId,
      )) as AgentsContentWriteResult | undefined;
      // AGENTS.md 保存结果经宿主原生通知提示（spec「设置页反馈语义」）；
      // agentsContentSaved 仍回发以复位 webview 的保存中状态。
      this.reportAgentsContentSave(result);
      this.context.postSettingsMessage(
        this.agentsContentSavedReply(scope, result),
      );
    } catch (error) {
      console.error("保存 AGENTS.md 失败:", error);
      const message = error instanceof Error ? error.message : String(error);
      vscode.window.showErrorMessage(`保存失败：${message}`);
      this.context.postSettingsMessage({
        command: "agentsContentSaved",
        scope,
        ok: false,
        error: String(error),
      });
    }
  }

  // ── 三档记忆编辑器的回包构造（设置 tab / chat 两个入口共用）─────────────
  //
  // 两个入口各自一套 switch，历史上就因为「只改一处」漂移过（#2086）。读状态与
  // 并发判定的字段一律由 CLI 决定，宿主只搬：不重算 hash、不改 ok/conflict 判定。

  /** Read reply: the CLI's content + read-state fields, forwarded as-is. */
  private agentsContentReply(
    scope: "user" | "project" | "local",
    result: AgentsContentReadResult,
  ): Record<string, unknown> {
    return {
      command: "agentsContentResponse",
      scope,
      content: result.content ?? "",
      path: result.path,
      exists: result.exists,
      readable: result.readable,
      hash: result.hash,
      ...(result.error !== undefined ? { error: result.error } : {}),
    };
  }

  /**
   * Read *failure* reply (the RPC itself threw). Same shape the CLI answers with
   * when it cannot read the file (EACCES/…): `readable: false` + `error`, with
   * `exists` a placeholder. `readable: false` is what makes the editor show the
   * failure state and **block saving** (spec 场景 10) — a bare empty `content`
   * would be indistinguishable from an empty file and one save would wipe it.
   * Both booleans must be present: the webview treats a reply without them as an
   * old host and goes back to "editable, no concurrency check".
   */
  private agentsContentFailureReply(
    scope: "user" | "project" | "local",
    error: unknown,
  ): Record<string, unknown> {
    return {
      command: "agentsContentResponse",
      scope,
      content: "",
      exists: true,
      readable: false,
      hash: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  /** Save reply: `ok` from the CLI, plus its `conflict`/`error` when refused. */
  private agentsContentSavedReply(
    scope: "user" | "project" | "local",
    result: AgentsContentWriteResult | undefined,
  ): Record<string, unknown> {
    return {
      command: "agentsContentSaved",
      scope,
      ok: result?.ok !== false,
      ...(result?.conflict !== undefined ? { conflict: result.conflict } : {}),
      ...(result?.error !== undefined ? { error: result.error } : {}),
    };
  }

  /** Native notification for a save: success only when the CLI said ok. */
  private reportAgentsContentSave(
    result: AgentsContentWriteResult | undefined,
  ): void {
    if (result?.ok !== false) {
      vscode.window.showInformationMessage("保存成功");
      return;
    }
    const reason =
      result?.error ?? (result?.conflict ? "文件已被外部改动" : "未知错误");
    vscode.window.showErrorMessage(`保存失败：${reason}`);
  }

  /** 技能/子代理/钩子/MCP 管理 RPC 服务端：设置 tab 独立于会话，数据经
   *   sidebar 会话的 CLI agent 读取（getSubagentConfigurations 等同源）。 */
  private getSettingsSession(): ChatSession {
    return this.context.getChatSession("sidebar");
  }

  /** 项目设置视图（内置插件 SDD 开关）：读取项目 .wave/settings.json 合并后的
   *  enabledPlugins，回包发给设置面板（pluginService 以工作区根目录为 workdir，
   *  归属键随包回带；无工作区窗口回 ""——webview 按不匹配丢弃=未加载）。 */
  private async handleSettingsGetProjectSettings(): Promise<void> {
    try {
      const result = await this.pluginService.getProjectSettings();
      this.context.postSettingsMessage({
        command: "projectSettings",
        enabledPlugins: result.enabledPlugins,
        workdir: this.pluginService.getWorkdir() ?? "",
      });
    } catch (error) {
      console.error("获取项目设置失败:", error);
      vscode.window.showErrorMessage("获取项目设置失败: " + error);
    }
  }

  /** 切换项目级内置插件（sdd@builtin 等）：写回 .wave/settings.json 后回发
   *  projectSettings 刷新开关，并提示一次「运行 /reload-plugins 使其生效」
   *  （与 chat 路由 handleSetBuiltinPluginEnabled 同语义）。 */
  private async handleSettingsSetBuiltinPluginEnabled(
    pluginId: string,
    enabled: boolean,
    scope: string,
  ): Promise<void> {
    try {
      const result = await this.pluginService.setBuiltinPluginEnabled(
        pluginId,
        enabled,
        scope as Scope,
      );
      this.context.postSettingsMessage({
        command: "projectSettings",
        enabledPlugins: result.enabledPlugins,
        workdir: this.pluginService.getWorkdir() ?? "",
      });

      vscode.window.showInformationMessage(PLUGIN_CHANGE_PENDING_MESSAGE);
    } catch (error) {
      console.error("修改项目设置失败:", error);
      vscode.window.showErrorMessage("修改项目设置失败: " + error);
    }
  }

  /**
   * 插件行的启用开关（spec ecosystem/plugin A-025）：写当前作用域那一层的
   * `enabledPlugins`，安装记录与缓存目录不动。成功后刷新设置页列表，只提示
   * 「待应用」——启停没有结果文案（原型未定义，桌面端同口径）。
   */
  private async handleSettingsPluginToggle(
    pluginId: string,
    scope: Scope | undefined,
    enabled: boolean,
  ): Promise<void> {
    try {
      if (enabled) {
        await this.pluginService.enablePlugin(pluginId, scope);
      } else {
        await this.pluginService.disablePlugin(pluginId, scope);
      }
      await this.handleSettingsListPlugins();
      vscode.window.showInformationMessage(PLUGIN_CHANGE_PENDING_MESSAGE);
    } catch (error) {
      console.error("启停插件失败:", error);
      vscode.window.showErrorMessage(`启停插件失败: ${error}`);
    }
  }

  /**
   * 设置页「补全模型」下拉的候选清单：与对话模型同源（`getConfiguredModels`
   * 会话级 RPC），经 sidebar 会话的 CLI agent 读取（同 `getSettingsSession` 的
   * 口径）；回包发给设置面板。读取失败降级为空列表——下拉仍可显示当前值
   * （无效值行内提示由设置页给出，spec ui/code-completion.md 故事 4 场景 4）。
   */
  private async handleSettingsGetConfiguredModels(): Promise<void> {
    let models: ConfiguredModel[] = [];
    let currentModel: string | undefined;
    try {
      const result =
        await this.getSettingsSession().agent?.getConfiguredModels();
      models = result?.models ?? [];
      currentModel = result?.currentModel;
    } catch (error) {
      console.error("获取模型列表失败:", error);
    }
    this.context.postSettingsMessage({
      command: "configuredModels",
      models,
      currentModel,
    });
  }

  /**
   * 插件市场：插件列表（回包发给设置面板，插件市场视图据此渲染）。
   * `refreshed` 标记 = 本次回包来自「打开界面触发的后台清单刷新」结束后的补发，
   * webview 据此收起界面内的「检查更新中」提示（spec 插件市场场景 12/13）。
   */
  private async handleSettingsListPlugins(refreshed = false): Promise<void> {
    try {
      const plugins = await this.pluginService.listPlugins();
      this.context.postSettingsMessage({
        command: "listPluginsResponse",
        plugins,
        ...(refreshed ? { refreshed: true } : {}),
        // 锚点工程（spec ecosystem/plugin A-018）：插件端即当前工作区文件夹。
        // 弹窗的 project / local 两档据此标明写进哪个工程；多根工作区取首根
        // （与 pluginService.getWorkdir 的 RPC 口径一致，否则「显示的工程」与
        // 「写进去的工程」会不是同一个）。
        anchorWorkdir: this.pluginService.getWorkdir(),
      });
    } catch (error) {
      console.error("获取插件列表失败:", error);
      vscode.window.showErrorMessage("获取插件列表失败: " + error);
    }
  }

  /** 插件市场：已注册市场列表（同上）。 */
  private async handleSettingsListMarketplaces(
    refreshed = false,
  ): Promise<void> {
    try {
      const marketplaces = await this.pluginService.listMarketplaces();
      this.context.postSettingsMessage({
        command: "listMarketplacesResponse",
        marketplaces,
        ...(refreshed ? { refreshed: true } : {}),
      });
    } catch (error) {
      console.error("获取市场列表失败:", error);
      vscode.window.showErrorMessage("获取市场列表失败: " + error);
    }
  }

  /**
   * 打开设置页插件市场视图时的后台清单刷新：只拉各市场检出、不升级任何插件
   * （spec 插件市场 A-013 场景 5）。刷新在后台进行、不阻塞界面，完成后把两份
   * 最新列表推给已打开的视图（场景 2）；失败按场景 9 静默记日志、不打扰用户。
   */
  private async handleSettingsRefreshMarketplaces(): Promise<void> {
    try {
      await this.pluginService.refreshMarketplaces();
    } catch (error) {
      console.error("刷新市场清单失败:", error);
    } finally {
      await this.handleSettingsListMarketplaces(true);
      await this.handleSettingsListPlugins(true);
    }
  }

  /**
   * 执行一次插件变更（安装/卸载/更新/更换作用域）并收尾：刷新插件列表，并按
   * 原型/需求文档逐字给宿主结果提示（spec 插件「插件市场操作提示」），失败经宿主
   * 提示告知原因（spec 插件市场场景 20）。
   *
   * 不再重建会话：插件变更只置一个「待应用」信号 + 一句提示，由用户敲
   * `/reload-plugins` 就地换装（docs/specs/ecosystem/plugin.md「插件变更的
   * 就地重载」；重建路径已于 2026-09-18 整体废弃）。
   */
  private async applyPluginChange(
    change: () => Promise<unknown>,
    failureMessage: string,
    successMessage: (result: unknown) => string,
  ): Promise<void> {
    try {
      const result = await change();
      await this.handleSettingsListPlugins();
      vscode.window.showInformationMessage(successMessage(result));
      vscode.window.showInformationMessage(PLUGIN_CHANGE_PENDING_MESSAGE);
    } catch (error) {
      console.error(`${failureMessage}:`, error);
      vscode.window.showErrorMessage(`${failureMessage}: ${error}`);
    }
  }

  /**
   * `/reload-plugins`：让 CLI 侧把磁盘上的插件状态就地换装进该进程内的全部 live
   * 会话（不重建会话、不打断正在生成的回合），完成后给一次性提示；有插件加载失败
   * 时如实回显失败清单——不回滚已成功的那部分（spec 场景 11）。
   */
  private async reloadPlugins(): Promise<void> {
    try {
      const result = await this.pluginService.reloadPlugins();
      if (result.failures.length > 0) {
        vscode.window.showInformationMessage(
          `${PLUGIN_RELOADED_MESSAGE}部分插件加载失败：${result.failures
            .map((failure) => `${failure.path}: ${failure.error}`)
            .join("；")}`,
        );
        return;
      }
      vscode.window.showInformationMessage(PLUGIN_RELOADED_MESSAGE);
    } catch (error) {
      console.error("插件重载失败:", error);
      vscode.window.showErrorMessage(`插件重载失败: ${error}`);
    }
  }

  /**
   * 执行一次市场变更（新增/移除）并收尾：市场列表与插件列表都要刷新——插件按
   * 所属市场组织，市场增减会改变插件集合（spec 插件市场场景 15），随后按市场
   * 清单里的名字给出成功通知（场景 20；新增取 RPC 回带的 KnownMarketplace.name，
   * 移除用请求名，均非用户输入）。
   */
  private async applyMarketplaceChange(
    change: () => Promise<unknown>,
    failureMessage: string,
    successMessage: (result: unknown) => string,
  ): Promise<void> {
    try {
      const result = await change();
      await this.handleSettingsListMarketplaces();
      await this.handleSettingsListPlugins();
      vscode.window.showInformationMessage(successMessage(result));
    } catch (error) {
      console.error(`${failureMessage}:`, error);
      vscode.window.showErrorMessage(`${failureMessage}: ${error}`);
    }
  }

  /**
   * 批量更新插件：按当前清单升级该市场内已安装且有新版本的插件、不拉取检出
   * （升级发生在 SDK 侧；清单刷新由打开视图时的 refreshMarketplaces 承担，
   * spec 插件市场 A-013），按实际升级数量给出宿主提示（场景 13）。
   */
  private async handleSettingsUpdateMarketplace(name?: string): Promise<void> {
    try {
      const { updated } = await this.pluginService.updateMarketplace(name);
      await this.handleSettingsListMarketplaces();
      await this.handleSettingsListPlugins();
      const marketLabel = name ? `「${name}」` : "当前市场";
      vscode.window.showInformationMessage(
        updated > 0
          ? `${marketLabel}已更新 ${updated} 个插件`
          : `${marketLabel}已是最新`,
      );
      // 批量更新同属插件变更：只有真的升级了插件才产生「待应用」信号
      // （spec plugin「插件变更的就地重载」场景 1）。
      if (updated > 0) {
        vscode.window.showInformationMessage(PLUGIN_CHANGE_PENDING_MESSAGE);
      }
    } catch (error) {
      console.error("更新市场失败:", error);
      vscode.window.showErrorMessage("更新市场失败: " + error);
    }
  }

  /**
   * 新建市场「本地路径」的系统目录选择器（VS Code 原生 showOpenDialog）。
   * 选定即回 path，用户取消/失败时只回 requestId（webview 据此清掉等待态）。
   */
  private async handleSettingsSelectPluginMarketFolder(
    requestId: string,
  ): Promise<void> {
    try {
      const selected = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        title: "选择插件市场目录",
      });
      this.context.postSettingsMessage({
        command: "pluginMarketFolderSelected",
        requestId,
        ...(selected && selected.length > 0
          ? { path: selected[0].fsPath }
          : {}),
      });
    } catch (error) {
      console.error("选择插件市场目录失败:", error);
      this.context.postSettingsMessage({
        command: "pluginMarketFolderSelected",
        requestId,
      });
    }
  }

  private async handleSettingsGetSubagentConfigurations(): Promise<void> {
    try {
      const session = this.getSettingsSession();
      const configurations = await session.getSubagentConfigurations();
      this.context.postSettingsMessage({
        command: "subagentConfigurationsResponse",
        configurations,
      });
    } catch (error) {
      console.error("Failed to get subagent configurations:", error);
    }
  }

  private async handleSettingsGetSkillMetadata(): Promise<void> {
    try {
      const session = this.getSettingsSession();
      const skills = await session.getSkillMetadata();
      this.context.postSettingsMessage({
        command: "skillMetadataResponse",
        skills,
      });
    } catch (error) {
      console.error("Failed to get skill metadata:", error);
    }
  }

  private async handleSettingsDeleteSkill(name: string): Promise<void> {
    try {
      const session = this.getSettingsSession();
      const success = await session.deleteSkill(name);
      // 写操作需 live agent（spec「设置页反馈语义」）：agent 缺失（deleteSkill
      // 静默返回 false）或对象不存在都不得无提示空转。
      if (success) {
        vscode.window.showInformationMessage(`已删除技能「${name}」`);
      } else {
        vscode.window.showErrorMessage(
          `删除技能失败: 未找到技能「${name}」或智能体未初始化`,
        );
      }
      const skills = await session.getSkillMetadata();
      this.context.postSettingsMessage({
        command: "skillMetadataResponse",
        skills,
      });
    } catch (error) {
      console.error("Failed to delete skill:", error);
      vscode.window.showErrorMessage("删除技能失败: " + error);
    }
  }

  private async handleSettingsDeleteSubagent(name: string): Promise<void> {
    try {
      const session = this.getSettingsSession();
      const success = await session.deleteSubagent(name);
      if (success) {
        vscode.window.showInformationMessage(`已删除子代理「${name}」`);
      } else {
        vscode.window.showErrorMessage(
          `删除子代理失败: 未找到子代理「${name}」或智能体未初始化`,
        );
      }
      const configurations = await session.getSubagentConfigurations();
      this.context.postSettingsMessage({
        command: "subagentConfigurationsResponse",
        configurations,
      });
    } catch (error) {
      console.error("Failed to delete subagent:", error);
      vscode.window.showErrorMessage("删除子代理失败: " + error);
    }
  }

  private async handleSettingsGetHooksByScope(
    scope: "user" | "project" | "plugin",
  ): Promise<void> {
    try {
      const session = this.getSettingsSession();
      const { hooks, configPath } = await session.getHooksByScope(scope);
      this.context.postSettingsMessage({
        command: "hooksResponse",
        // 归属键：请求 scope 恒回带（webview 切 Tab 过期即弃）
        scope,
        hooks,
        // 钩子所在 settings.json 的绝对路径（GUI「编辑」打开文件用）
        configPath,
      });
    } catch (error) {
      console.error("Failed to get hooks by scope:", error);
    }
  }

  private async handleSettingsDeleteHook(
    scope: "user" | "project",
    hookName: string,
  ): Promise<void> {
    const session = this.getSettingsSession();
    // deleteHook 无返回值：agent 缺失时 ChatSession 静默早退，须显式防御
    // （spec「设置页反馈语义」——写操作无 live agent 不得空转）。
    if (!session.agent) {
      vscode.window.showErrorMessage("删除钩子失败: 智能体未初始化");
      return;
    }
    try {
      await session.deleteHook(scope, hookName);
      vscode.window.showInformationMessage(`已删除钩子「${hookName}」`);
      const { hooks, configPath } = await session.getHooksByScope(scope);
      this.context.postSettingsMessage({
        command: "hooksResponse",
        // 归属键：请求 scope 恒回带（同 handleSettingsGetHooksByScope）
        scope,
        hooks,
        configPath,
      });
    } catch (error) {
      console.error("Failed to delete hook:", error);
      vscode.window.showErrorMessage("删除钩子失败: " + error);
    }
  }

  private async handleSettingsGetMcpServers(): Promise<void> {
    try {
      const session = this.getSettingsSession();
      const servers = await session.getMcpServers();
      this.context.postSettingsMessage({
        command: "mcpServersResponse",
        servers,
      });
    } catch (error) {
      console.error("Failed to get MCP servers:", error);
    }
  }

  private async handleSettingsGetMcpConfigPaths(): Promise<void> {
    try {
      const session = this.getSettingsSession();
      this.context.postSettingsMessage({
        command: "mcpConfigPathsResponse",
        userPath: await session.getUserMcpConfigPath(),
        projectPath: await session.getProjectMcpConfigPath(),
      });
    } catch (error) {
      console.error("Failed to get MCP config paths:", error);
    }
  }

  private async handleSettingsConnectMcpServer(
    serverName: string,
  ): Promise<void> {
    try {
      const session = this.getSettingsSession();
      await session.connectMcpServer(serverName);
    } catch (error) {
      console.error("Failed to connect MCP server:", error);
      vscode.window.showErrorMessage("连接 MCP 服务器失败: " + error);
    }
  }

  private async handleSettingsDisconnectMcpServer(
    serverName: string,
  ): Promise<void> {
    try {
      const session = this.getSettingsSession();
      await session.disconnectMcpServer(serverName);
      // Refresh the list regardless of the return value: the SDK's
      // onMcpServersChange push may not fire on every path (early return /
      // teardown error), and without it the webview「断开中…」spinner never
      // settles. Mirrors handleSettingsRemoveMcpServer below.
      const servers = await session.getMcpServers();
      this.context.postSettingsMessage({
        command: "mcpServersResponse",
        servers,
      });
    } catch (error) {
      console.error("Failed to disconnect MCP server:", error);
      vscode.window.showErrorMessage("断开 MCP 服务器失败: " + error);
    }
  }

  private async handleSettingsCompleteMcpAuthorization(
    serverName: string,
    value: string,
  ): Promise<void> {
    try {
      const session = this.getSettingsSession();
      const result = await session.completeMcpAuthorization(serverName, value);
      if (!result.ok && result.error) {
        vscode.window.showErrorMessage(`授权未完成：${result.error}`);
      }
      const servers = await session.getMcpServers();
      this.context.postSettingsMessage({
        command: "mcpServersResponse",
        servers,
      });
    } catch (error) {
      console.error("完成 MCP 授权失败:", error);
      vscode.window.showErrorMessage("完成 MCP 授权失败: " + error);
    }
  }

  private async handleSettingsReauthorizeMcpServer(
    serverName: string,
  ): Promise<void> {
    try {
      const session = this.getSettingsSession();
      await session.reauthorizeMcpServer(serverName);
      const servers = await session.getMcpServers();
      this.context.postSettingsMessage({
        command: "mcpServersResponse",
        servers,
      });
    } catch (error) {
      console.error("重新授权 MCP 服务器失败:", error);
      vscode.window.showErrorMessage("重新授权 MCP 服务器失败: " + error);
    }
  }

  private async handleSettingsClearMcpAuthorization(
    serverName: string,
  ): Promise<void> {
    try {
      const session = this.getSettingsSession();
      const result = await session.clearMcpAuthorization(serverName);
      // Only a server-confirmed revocation may be reported as 撤销.
      const message = !result.ok
        ? `清除 MCP 授权失败：${result.error ?? "未知错误"}`
        : result.revoked
          ? `已清除 MCP 服务器 "${serverName}" 的授权，并在授权服务器上撤销了它`
          : (result.note ??
            `已清除 MCP 服务器 "${serverName}" 在本机的授权凭据`);
      if (result.ok) vscode.window.showInformationMessage(message);
      else vscode.window.showErrorMessage(message);
      const servers = await session.getMcpServers();
      this.context.postSettingsMessage({
        command: "mcpServersResponse",
        servers,
      });
    } catch (error) {
      console.error("清除 MCP 授权失败:", error);
      vscode.window.showErrorMessage("清除 MCP 授权失败: " + error);
    }
  }

  private async handleSettingsRemoveMcpServer(
    scope: "user" | "project",
    serverName: string,
  ): Promise<void> {
    try {
      const session = this.getSettingsSession();
      const success = await session.removeMcpServer(scope, serverName);
      if (success) {
        vscode.window.showInformationMessage(
          `已移除 MCP 服务器「${serverName}」`,
        );
      } else {
        vscode.window.showErrorMessage(
          `移除 MCP 服务器失败: 未找到服务器「${serverName}」或智能体未初始化`,
        );
      }
      const servers = await session.getMcpServers();
      this.context.postSettingsMessage({
        command: "mcpServersResponse",
        servers,
      });
    } catch (error) {
      console.error("Failed to remove MCP server:", error);
      vscode.window.showErrorMessage("移除 MCP 服务器失败: " + error);
    }
  }

  private async handleRequestHistory(
    requestId: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    try {
      const result = (await this.utilityClient.request("getPromptHistory")) as {
        history: unknown[];
      };
      this.context.postMessage(
        {
          command: "historyResponse",
          // 归属键：请求 requestId 原样带回（webview 过期即弃）
          requestId,
          history: result.history,
        },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error(`获取 ${viewType} 历史记录失败:`, error);
      this.context.postMessage(
        {
          command: "historyError",
          error: "获取历史记录失败: " + error,
        },
        viewType,
        windowId,
      );
    }
  }

  private async handleSearchHistory(
    query: string,
    requestId: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    try {
      const result = (await this.utilityClient.request("searchPromptHistory", {
        query,
      })) as { history: unknown[] };
      this.context.postMessage(
        {
          command: "historyResponse",
          // 归属键：请求 requestId 原样带回（webview 过期即弃）
          requestId,
          history: result.history,
        },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error(`搜索 ${viewType} 历史记录失败:`, error);
      this.context.postMessage(
        {
          command: "historyError",
          error: "搜索历史记录失败: " + error,
        },
        viewType,
        windowId,
      );
    }
  }

  /**
   * `/rewind`：截断由 CLI 完成，宿主不定位锚点、不截断、不留引用（spec
   * ui/message-rendering-system.md「宿主不保留消息内容」场景 6）。回滚后的列表
   * 由随后的那次快照现取首屏那一页 —— 回滚到一个很早的消息时，那页之后的历史
   * 由用户上翻再要，不在这一刻整份构造一遍。
   *
   * 旧 webview / 远程页不带 `requestId`，因此只是少了那条 `rewindResult` 回执，
   * 列表照样推。
   */
  private async handleRewindToMessage(
    messageId: string,
    requestId?: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    // The webview already showed the confirmation dialog — execute directly.
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      await session.rewindToMessage(messageId);
      if (requestId) {
        this.context.postMessage(
          {
            command: "rewindResult",
            requestId,
            messageId,
            ok: true,
          },
          viewType,
          windowId,
        );
      }
      await this.handleWebviewReady(viewType, windowId);
      this.context.postMessage({ command: "focusInput" }, viewType, windowId);
      this.context.postMessage(
        { command: "scrollToBottom" },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error(`回滚 ${viewType} 会话失败:`, error);
      if (requestId) {
        this.context.postMessage(
          {
            command: "rewindResult",
            requestId,
            messageId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          },
          viewType,
          windowId,
        );
      }
      vscode.window.showErrorMessage("回滚失败: " + error);
    }
  }

  /**
   * Fork 新会话：切点由 webview 给（spec ui/message-actions.md 故事 3），SDK 会把
   * 它挪到那一轮的末尾再复制，所以这里不校验、也不再往上找一个消息。**不给切点**
   * 就是输入框里的 `/branch`——从末尾整段复制（spec
   * commands/branch-command.md「在界面里也能整段另开一条」）。
   *
   * 成功后与回滚同一条收尾路线 —— 列表由 `handleWebviewReady` 按首屏现取，
   * 因为此时当前会话已经是新的那一个了；插件端不开第二个面板，`handleWebviewReady`
   * 把**当前这个**面板重绑到新会话上（就是这条路线自然的结果）。
   */
  private async handleForkSession(
    messageId: string | undefined,
    requestId?: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      const created = await session.branchSession(messageId);
      if (requestId) {
        this.context.postMessage(
          {
            command: "forkResult",
            requestId,
            ...(messageId !== undefined ? { messageId } : {}),
            ok: true,
            // 页面用它在提示里点名「已复制为「X」」。
            title: created.title,
          },
          viewType,
          windowId,
        );
      }
      // Fork 到这里已经成功（ok:true 已发出）：下面的收尾失败不能回 ok:false，
      // 否则页面以为没切成、用户再点一次，真的多出一条会话。
      try {
        await this.handleWebviewReady(viewType, windowId);
        this.context.postMessage({ command: "focusInput" }, viewType, windowId);
        this.context.postMessage(
          { command: "scrollToBottom" },
          viewType,
          windowId,
        );
      } catch (tailError) {
        console.error(`Fork ${viewType} 已成功，刷新 webview 失败:`, tailError);
      }
    } catch (error) {
      console.error(`Fork ${viewType} 会话失败:`, error);
      if (requestId) {
        this.context.postMessage(
          {
            command: "forkResult",
            requestId,
            ...(messageId !== undefined ? { messageId } : {}),
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          },
          viewType,
          windowId,
        );
      }
      vscode.window.showErrorMessage("Fork 失败: " + error);
    }
  }

  private async handleListRewindCheckpoints(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      const { checkpoints } =
        (await session.agent?.listRewindCheckpoints()) ?? { checkpoints: [] };
      this.context.postMessage(
        {
          command: "rewindCheckpoints",
          checkpoints,
        },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error(`获取 ${viewType} 回退检查点失败:`, error);
      this.context.postMessage(
        {
          command: "rewindCheckpoints",
          checkpoints: [],
        },
        viewType,
        windowId,
      );
    }
  }

  private async handleGetConfiguredModels(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      const result = (await session.agent?.getConfiguredModels()) ?? {
        models: [],
        currentModel: undefined,
      };
      this.context.postMessage(
        {
          command: "configuredModels",
          models: result.models,
          currentModel: result.currentModel,
        },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error(`获取 ${viewType} 模型列表失败:`, error);
      this.context.postMessage(
        {
          command: "configuredModels",
          models: [],
          currentModel: undefined,
        },
        viewType,
        windowId,
      );
    }
  }

  private async handleSetModel(
    model: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      await session.agent?.setModel(model);
    } catch (error) {
      console.error(`设置 ${viewType} 模型失败:`, error);
    }
  }

  private async handleAskBtw(
    question: string,
    requestId?: string,
    history?: BtwHistoryTurn[],
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
    segmentId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      const answer = await session.askBtw(question, {
        requestId,
        history,
        segmentId,
      });
      this.context.postMessage(
        {
          command: "btwResponse",
          question,
          requestId,
          answer,
        },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error(`旁路提问 ${viewType} 失败:`, error);
      this.context.postMessage(
        {
          command: "btwError",
          question,
          requestId,
          error: error instanceof Error ? error.message : String(error),
        },
        viewType,
        windowId,
      );
    }
  }

  private async handleOpenFile(
    filePath: string,
    startLine?: number,
    endLine?: number,
  ) {
    if (!filePath) return;

    // Executables stop here: the `vscode.open` fallback below hands the file to
    // the OS handler, which for an `.exe` / `.app` / `.msi` means running it.
    // The message layer already refuses to route delivered executables here;
    // this is the gate that holds when the request arrives anyway
    // (spec core/send-user-file-tool.md 用户故事「可执行文件不让打开」).
    if (isBlockedExecutablePath(filePath)) {
      vscode.window.showWarningMessage(
        "出于安全，不打开可执行文件: " + filePath,
      );
      return;
    }

    const uri = vscode.Uri.file(filePath);
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document);

      if (startLine !== undefined) {
        const start = new vscode.Position(Math.max(0, startLine - 1), 0);
        const end = new vscode.Position(
          Math.max(0, (endLine || startLine) - 1),
          0,
        );
        editor.selection = new vscode.Selection(start, end);
        editor.revealRange(
          new vscode.Range(start, end),
          vscode.TextEditorRevealType.InCenter,
        );
      }
    } catch {
      // Binary files (images, PDFs, etc.) cannot be opened as text —
      // fall back to VS Code's built-in viewer.
      try {
        await vscode.commands.executeCommand("vscode.open", uri);
      } catch (fallbackError) {
        console.error("打开文件失败:", fallbackError);
        vscode.window.showErrorMessage("打开文件失败: " + fallbackError);
      }
    }
  }

  private async handleOpenExternal(url: string) {
    if (!url) return;

    try {
      await vscode.env.openExternal(vscode.Uri.parse(url));
    } catch (error) {
      console.error("打开外部链接失败:", error);
      vscode.window.showErrorMessage("打开外部链接失败: " + error);
    }
  }

  private async handlePreviewImage(filePath: string) {
    if (!filePath) return;

    try {
      const uri = vscode.Uri.file(filePath);
      await vscode.commands.executeCommand("vscode.open", uri);
    } catch (error) {
      console.error("预览图片失败:", error);
      vscode.window.showErrorMessage("预览图片失败: " + error);
    }
  }

  private async handleGetProjectSettings(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    try {
      const result = await this.pluginService.getProjectSettings();
      this.context.postMessage(
        {
          command: "projectSettings",
          enabledPlugins: result.enabledPlugins,
          // 归属键：请求所用 workdir（pluginService = 工作区根目录）恒回带
          workdir: this.pluginService.getWorkdir() ?? "",
        },
        viewType,
        windowId,
      );
    } catch (error) {
      vscode.window.showErrorMessage("获取项目设置失败: " + error);
    }
  }

  private async handleSetBuiltinPluginEnabled(
    pluginId: string,
    enabled: boolean,
    scope: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    try {
      const result = await this.pluginService.setBuiltinPluginEnabled(
        pluginId,
        enabled,
        scope as Scope,
      );
      this.context.postMessage(
        {
          command: "projectSettings",
          enabledPlugins: result.enabledPlugins,
          // 归属键：同 chat 路由 handleGetProjectSettings
          workdir: this.pluginService.getWorkdir() ?? "",
        },
        viewType,
        windowId,
      );

      // 插件变更不重建任何会话：只提示一次，由 /reload-plugins 就地生效
      // （spec plugin「插件变更的就地重载」场景 1–2）。
      vscode.window.showInformationMessage(PLUGIN_CHANGE_PENDING_MESSAGE);
    } catch (error) {
      vscode.window.showErrorMessage("修改项目设置失败: " + error);
    }
  }

  private async handleSetPermissionMode(
    mode: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      await session.setPermissionMode(mode as PermissionMode);
    } catch (error) {
      console.error(`设置 ${viewType} 权限模式失败:`, error);
      vscode.window.showErrorMessage("设置权限模式失败: " + error);
    }
  }

  private async handleDeleteQueuedMessage(
    index: number,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    await session.deleteQueuedMessage(index);
  }

  private async handleUpdateQueuedMessage(
    id: string,
    text: string,
    images: Array<{ path: string; mimeType: string }> | undefined,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    const ok = await session.updateQueuedMessage(id, text, images);
    if (!ok) {
      this.context.postMessage(
        {
          command: "updateQueuedMessageMissing",
          id,
        },
        viewType,
        windowId,
      );
    }
  }

  private async handleDeleteQueuedMessageById(
    id: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    await session.deleteQueuedMessageById(id);
  }

  private handleUpdateInputContent(
    content: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    session.inputContent = content;
  }

  private async sendMessageToAgent(
    text: string,
    images?: Array<{ data: string; mediaType: string }>,
    force?: boolean,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      await session.sendMessage(text, images, force);
    } catch (error) {
      console.error(`发送消息给 ${viewType} 智能体时出错:`, error);
      vscode.window.showErrorMessage(
        `发送消息失败: ${error}。详情见 CodeWave IDE 输出面板或 ~/.wave/logs/cli.log`,
      );
    }
  }

  private async abortMessage(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    // 中断 = 这一轮作废，挂在它身上的待确认也一起作废（spec ui/confirm-ui.md
    // 边界「中断本轮之后那张卡会残留吗」）：卡片现在是消息流里的一行，不撤就是
    // 一张「本轮已经结束、卡还在等」的僵尸卡。收尾与「别处已答完」同款：删记录、
    // 用 undefined 了结 promise（本端不再回包）、让 webview 收卡。
    for (const [confirmationId, pending] of session.pendingConfirmations) {
      session.pendingConfirmations.delete(confirmationId);
      pending.resolve(undefined);
      this.context.postMessage(
        { command: "hideConfirmation", confirmationId },
        viewType,
        windowId,
      );
    }
    await session.abortMessage();
  }

  /**
   * `/remote-control` 弹窗：把「本窗口的会话是否正被手机接管」查出来/连上/断开。
   *
   * 问的是**本窗口自己的** `wave --stdio` 子进程，而不是常驻 daemon：手机要在
   * 哪套会话上做审批，就必须由持有那套会话的进程去连 relay（见 remoteControlSink
   * 的头注），而本窗口的会话在这个子进程里。子进程是宿主拉起来的，所以这里只需
   * 转发它给的快照。
   *
   * 三种失败一律回 `error`（不是伪造一个 `state: "error"` 快照）：最常见的
   * 「子进程根本没开远程控制」由 bridge 直接抛出带 `enableRemoteControl` 提示的
   * 原文，弹窗照登即可；relay 侧的失败才走快照的 `state: "error"`。
   */
  private async handleRemoteControl(
    action: string,
    name: string | undefined,
    requestId: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const reply = (payload: {
      snapshot?: RemoteControlSnapshot;
      error?: string;
    }) =>
      this.context.postMessage(
        { command: "remoteControlResponse", requestId, ...payload },
        viewType,
        windowId,
      );
    try {
      const agent = this.context.getChatSession(
        viewType || "tab",
        windowId,
      ).agent;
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
   * 设置 tab 里的「远程控制」项：同一个问题的另一条路由。
   *
   * 与上面的 handleRemoteControl 问的是**同一个** `wave --stdio` 子进程，差别只在
   * 两条：① 走 utilityClient 的 RPC 而不是某个会话的 agent——设置 tab 没有会话，
   * 而 `remoteControl*` 在 bridge 里本来就是进程级的（不看 sessionId）；② 回包发给
   * 设置面板（postSettingsMessage）而不是聊天 webview。失败同样如实回 error，
   * 由设置页逐字显示（最常见的是子进程没开 `enableRemoteControl`）。
   */
  private async handleSettingsRemoteControl(
    action: string,
    name: string | undefined,
    requestId: string,
  ) {
    const reply = (payload: {
      snapshot?: RemoteControlSnapshot;
      error?: string;
    }) =>
      this.context.postSettingsMessage({
        command: "remoteControlResponse",
        requestId,
        ...payload,
      });
    try {
      const snapshot = await this.utilityClient.request(
        action === "connect"
          ? "remoteControlConnect"
          : action === "disconnect"
            ? "remoteControlDisconnect"
            : "remoteControlStatus",
        name === undefined ? {} : { name },
      );
      reply({ snapshot: snapshot as RemoteControlSnapshot });
    } catch (error) {
      reply({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async clearChat(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    // 单会话原地清空：压缩进行中或存在正在运行的后台任务（shell/subagent/
    // workflow）时静默忽略 —— webview 已禁用按钮，此为覆盖「通知在途」竞态窗口
    // 与其它调用方的 host 侧双防线（spec session-management.md「插件端聊天
    // 头部」场景 6/7；压缩中清空会让压缩摘要写进清空后的新会话 —— spec
    // message-compact.md「压缩期间的会话保护」）。
    if (
      session.isCompacting ||
      session.backgroundTasks.some((t) => t.status === "running")
    )
      return;
    try {
      // `session.clearChat()` 已经把清空后的列表取回来了：回包原样交给界面，
      // 宿主不存（spec ui/message-rendering-system.md「宿主不保留消息内容」场景
      // 9）。清空后它就是一张空表，界面拿到才会真的清屏。
      const messages = await session.clearChat();
      this.context.postMessage(
        {
          command: "updateMessages",
          messages,
        },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error(`清除 ${viewType} 聊天会话失败:`, error);
      vscode.window.showErrorMessage("清除聊天失败: " + error);
    }
  }

  private async compactChat(
    customInstructions: string | undefined,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      await session.compact(customInstructions);
    } catch (error) {
      console.error(`压缩 ${viewType} 聊天会话失败:`, error);
      vscode.window.showErrorMessage("压缩对话失败: " + error);
    }
  }

  private async restoreSession(
    sessionId: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    if (!sessionId) return;
    const session = this.context.getChatSession(viewType || "tab", windowId);
    // 同 clearChat 守卫：压缩进行中或后台任务运行期间禁止原地恢复历史会话。
    if (
      session.isCompacting ||
      session.backgroundTasks.some((t) => t.status === "running")
    )
      return;
    try {
      // 恢复后的列表必须推给界面，否则它只会停在欢迎页（Regression 9cea65ea）。
      // 推的是现取的首屏那一页 + 「还有没有更早」：宿主不在中间留任何一份（spec
      // ui/message-rendering-system.md「宿主不保留消息内容」场景 1）。
      await session.restoreSession(sessionId);
      const page = await session.getInitialPage();
      this.context.postMessage(
        {
          command: "updateMessages",
          messages: page.messages,
          hasEarlier: page.hasEarlier,
          truncated: page.truncated,
        },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error(`恢复 ${viewType} 会话失败:`, error);
      vscode.window.showErrorMessage("恢复会话失败: " + error);
    }
  }

  /**
   * 会话自定义标题（spec ui/session-management.md「会话自定义标题（重命名）」）：
   * 插件端的唯一入口是聊天面板头部标题本身，因此目标恒为当前会话。标题作为保留
   * 条目写进会话自己的 JSONL 文件（跨宿主共享），写盘成功后把新标题推回界面：
   * `updateCurrentSession`（头部即时更新）+ 会话列表（列表/重启后仍显示自定义
   * 标题）。失败必须回 `ok:false`，界面据此回滚乐观标题（不得静默失败）。
   */
  private async renameSession(
    sessionId: string,
    title: string,
    requestId: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const trimmed = title.trim();
    const reply = (ok: boolean, error?: string) =>
      this.context.postMessage(
        {
          command: "sessionRenamed",
          requestId,
          sessionId,
          title: trimmed,
          ok,
          error,
        },
        viewType,
        windowId,
      );
    // 空标题不是「清除标题」的信号（spec 场景 7）。
    if (!trimmed) {
      reply(false, "标题不能为空");
      return;
    }
    const session = this.context.getChatSession(viewType || "tab", windowId);
    const agent = session.agent;
    // 头部显示的是当前会话；会话已在请求途中被切换时宁可失败也不改名到别的会话。
    if (!agent || agent.sessionId !== sessionId) {
      reply(false, "会话已切换，请重试");
      return;
    }
    try {
      await agent.renameSession(trimmed);
    } catch (error) {
      reply(false, error instanceof Error ? error.message : String(error));
      return;
    }
    this.context.postMessage(
      {
        command: "updateCurrentSession",
        session: {
          id: agent.sessionId,
          sessionType: "main",
          workdir: agent.sessionCwd ?? agent.currentWorkdir,
          lastActiveAt: new Date(),
          latestTotalTokens: agent.latestTotalTokens,
          customTitle: trimmed,
        },
      },
      viewType,
      windowId,
    );
    await this.context.listSessions(viewType, windowId);
    reply(true);
  }

  private async handleFileSuggestionsRequest(
    filterText: string,
    requestId: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    try {
      // 子代理条目与文件建议走同一条回包：`@` 下拉在 webview 里只认一个列表，
      // 分成两条消息会让排序与键盘导航各写一套（spec
      // multi-agent/subagent.md「显式子代理调用」）。
      const [files, agents] = await Promise.all([
        this.fileService.findWorkspaceFiles(filterText),
        this.getAgentMentionItems(viewType || "tab", windowId),
      ]);
      this.context.postMessage(
        {
          command: "fileSuggestionsResponse",
          suggestions: [...agents, ...files],
          filterText: filterText,
          requestId: requestId,
        },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error(`获取 ${viewType} 文件建议失败:`, error);
      this.context.postMessage(
        {
          command: "fileSuggestionsError",
          error: "获取文件建议失败: " + error,
          requestId: requestId,
        },
        viewType,
        windowId,
      );
    }
  }

  /**
   * `@` 下拉里的子代理条目。宿主只报「有哪些子代理」，名字/描述的过滤在 webview
   * 做（与 IDE 固定条目同一处，见 spec `multi-agent/subagent.md` 验收场景 2）。
   *
   * 读不到就返回空：这是候选增强，不该让文件建议整条失败。
   */
  private async getAgentMentionItems(
    viewType: "sidebar" | "tab" | "window",
    windowId?: string,
  ): Promise<Record<string, string | boolean>[]> {
    try {
      const session = this.context.getChatSession(viewType, windowId);
      const configurations = await session.getSubagentConfigurations();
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
      console.error("获取子代理建议失败:", error);
      return [];
    }
  }

  /** 读 IDE 上下文（@终端 / @问题）。读取失败按「不可用」回包，绝不抛给 webview。 */
  private async handleIdeContextRequest(
    providers: string[],
    requestId: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const supported = providers.filter(
      (provider): provider is IdeContextProvider =>
        provider === "terminal" || provider === "problems",
    );
    let results;
    try {
      results = await this.ideContextService.read(supported);
    } catch (error) {
      results = supported.map((provider) => ({
        provider,
        ok: false,
        reason: `读取失败：${error instanceof Error ? error.message : String(error)}`,
      }));
    }
    this.context.postMessage(
      { command: "ideContextResponse", requestId, results },
      viewType,
      windowId,
    );
  }

  private async handleUploadFilesToArtifacts(
    files: Array<{ name: string; data: ArrayBuffer }>,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    try {
      const { uploadedFiles, errors } =
        await this.fileService.uploadFilesToArtifacts(files);
      if (uploadedFiles.length > 0) {
        this.context.postMessage(
          {
            command: "uploadSuccess",
            uploadedFiles: uploadedFiles,
            message: `成功上传 ${uploadedFiles.length} 个文件到临时目录`,
          },
          viewType,
          windowId,
        );
        vscode.window.showInformationMessage(
          `成功上传 ${uploadedFiles.length} 个文件到临时目录`,
        );
      }
      if (errors.length > 0) {
        this.context.postMessage(
          {
            command: "uploadError",
            errors: errors,
            message: `部分文件上传失败: ${errors.length} 个错误`,
          },
          viewType,
          windowId,
        );
        vscode.window.showErrorMessage(
          `部分文件上传失败: ${errors.length} 个错误`,
        );
      }
    } catch (error) {
      console.error(`文件上传处理失败:`, error);
      this.context.postMessage(
        {
          command: "uploadError",
          error: "文件上传处理失败: " + error,
        },
        viewType,
        windowId,
      );
    }
  }

  private async handleConfirmationResponse(
    confirmationId: string,
    approved: boolean,
    decision: unknown,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    const pending = session.pendingConfirmations.get(confirmationId);
    if (!pending) {
      console.warn(`收到 ${viewType} 未知确认响应:`, confirmationId);
      return;
    }
    session.pendingConfirmations.delete(confirmationId);
    if (approved) {
      if (decision) {
        pending.resolve(decision as PermissionDecision);
      } else {
        pending.resolve({ behavior: "allow" } as PermissionDecision);
      }
    } else {
      pending.resolve({ behavior: "deny", message: "用户拒绝了操作" });
      await session.abortMessage();
    }
    this.context.postMessage({ command: "focusInput" }, viewType, windowId);
    this.context.postMessage({ command: "scrollToBottom" }, viewType, windowId);
  }

  private async handleGetConfiguration(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ): Promise<void> {
    try {
      const config = await this.configService.loadConfiguration();
      this.context.postMessage(
        {
          command: "configurationResponse",
          configurationData: config,
        },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error(`Failed to get ${viewType} configuration:`, error);
      this.context.postMessage(
        {
          command: "configurationError",
          error: "Failed to load configuration: " + error,
        },
        viewType,
        windowId,
      );
    }
  }

  private async handleUpdateConfiguration(
    configData: unknown,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ): Promise<void> {
    try {
      await this.configService.saveConfiguration(
        configData as Partial<ConfigurationData>,
      );

      // 同 settings 路由：用户偏好经用户级 settings.json 实时重载生效，保存不
      // 重建会话（spec agent-config「配置变更不再需要重建会话」场景 1–2）。

      // 成功**不弹提示**（spec「设置页反馈语义」；chat 路由与 settings 路由
      // 同语义，避免双 switch 漂移）：即时提交下控件的新状态就是回执。
      this.context.postMessage(
        { command: "configurationUpdated" },
        viewType,
        windowId,
      );
      this.context.postMessage({ command: "focusInput" }, viewType, windowId);
      this.context.postMessage(
        { command: "scrollToBottom" },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error(`Failed to update ${viewType} configuration:`, error);
      const message = error instanceof Error ? error.message : String(error);
      this.reportConfigurationFailure(configData, message);
      this.context.postMessage(
        {
          command: "configurationError",
          error: "Failed to save configuration: " + error,
        },
        viewType,
        windowId,
      );
    }
  }

  /**
   * 首屏/切会话/窗口重载/回滚之后那次快照。
   *
   * 列表只是「这次快照的载荷」：宿主不留字段、不留引用（spec
   * ui/message-rendering-system.md「宿主不保留消息内容，用的时候现取」场景 1 / 9）。
   * 只取首屏那一页，更早的由用户上翻时按游标再来要。
   */
  private async handleWebviewReady(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ): Promise<void> {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    // 补发宿主缓存的那条启动阶段（spec ui/stdio-transport.md「首次启动的进度
    // 文案」）：CLI 自装依赖、宿主拷 CLI 都可能在这个面板挂载之前就报过了，那时
    // 推出去没人收——现在面板在了，加载动画下方该显示的是最后一步。
    const startupStage = peekStartupStageText();
    if (startupStage) {
      this.context.postMessage(
        { command: "loadingStage", text: startupStage },
        viewType,
        windowId,
      );
    }
    if (!session.agent) {
      await this.context.initializeAgent(viewType || "tab", windowId);
    }
    const initialPage = await session.getInitialPage();
    const messages = initialPage.messages;
    const configurationData = await this.configService.loadConfiguration();
    const sessions = await this.sessionService.getSessionsList();
    let isAuthenticated = false;
    // 凭据形态（spec desktop-account「认证方式」）：发送入口与欢迎页 CTA 的判据。
    let credential: AccountCredential | undefined;
    try {
      const authResult = (await this.utilityClient.request(
        "getAuthStatus",
      )) as {
        isAuthenticated: boolean;
        credential?: AccountCredential;
        user?: { id: string; email?: string };
        serverUrl: string;
      };
      isAuthenticated = authResult.isAuthenticated;
      credential = authResult.credential;
      // 服务地址随认证响应下发（配置回包不再携带它）：webview 的「企业控制台 /
      // 帮助文档」按钮读 authStatusResponse.serverUrl。
      this.context.postMessage(
        {
          command: "authStatusResponse",
          isAuthenticated: authResult.isAuthenticated,
          credential: authResult.credential,
          user: authResult.user,
          serverUrl: authResult.serverUrl,
        },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error("Failed to get auth status on webview ready:", error);
    }
    const pendingConfirmations = Array.from(
      session.pendingConfirmations.entries(),
    ).map(([confirmationId, pending]) => ({
      confirmationId,
      toolName: pending.toolName,
      confirmationType: pending.confirmationType,
      toolInput: pending.toolInput,
      suggestedPrefix: pending.suggestedPrefix,
      permissionMode: pending.permissionMode,
      outsideSafeZoneDirectory: pending.outsideSafeZoneDirectory,
      oldContent: pending.oldContent,
    }));

    // 首屏就是整份列表（spec ui/message-rendering-system.md「首屏就是整份列表，
    // 不分页」）：这次 pull 的回包就是全部，列表从最近一次压缩开始。
    this.context.postMessage(
      {
        command: "setInitialState",
        messages,
        hasEarlier: initialPage.hasEarlier,
        truncated: initialPage.truncated,
        tasks: session.tasks,
        backgroundTasks: session.backgroundTasks,
        workflowRuns: session.workflowRuns,
        inputContent: session.inputContent,
        isStreaming: session.isStreaming,
        isCommandRunning: session.isCommandRunning,
        sessions: sessions,
        session:
          session.sessionId && session.agent
            ? {
                id: session.sessionId,
                sessionType: "main",
                workdir: session.agent.currentWorkdir,
                lastActiveAt: new Date(),
                latestTotalTokens: session.agent.latestTotalTokens,
              }
            : undefined,
        configurationData,
        pendingConfirmations,
        permissionMode: session.agent?.getPermissionMode(),
        queuedMessages: session.messageQueue,
        isAuthenticated,
        ...(credential ? { credential } : {}),
        workdir: session.agent?.currentWorkdir,
      },
      viewType,
      windowId,
    );

    // Replay the session's context-usage percentage. A webview that was
    // re-created (window reload) runs webviewReady long after the last token
    // change, so no contextUsage notification is in flight — and the webview
    // clears the ring on every session switch — leaving it empty until a new
    // turn. The session refreshed the value on the pull above (its own, or the
    // one `/rewind` already made); post it after setInitialState so it is
    // attributed to the incoming session (same ordering as the desktop replay).
    //
    // 这条重放**只有百分比**：它搭的是 `getMessages` 回包，那份回包本来就只报
    // percent。消费端把缺字段读成「这一份没说」（环照常、上下文卡的 tokens 行
    // 不画），而不是零 —— tokens / window 由下一次 `contextUsage` 推送一起带来。
    const contextUsagePercent = session.contextUsagePercent;
    if (contextUsagePercent !== undefined) {
      this.context.postMessage(
        { command: "contextUsage", percent: contextUsagePercent },
        viewType,
        windowId,
      );
    }

    // 插件 mod 面板（spec ecosystem/plugin-mods.md「生命周期」）：webview 重建
    // 之后靠这份元信息把 mod tab 补回来，否则用户要等 mod 下一次
    // `$.ui.invalidate` 才能再看到面板。回放的都是 `stale` 帧（新 surface 手里
    // 没有树），由 webview 自己来要。
    void session
      .getModPanels()
      .then((panels) => {
        for (const payload of panels) {
          this.context.postMessage(
            { command: "desktopModPanelUpdate", payload },
            viewType,
            windowId,
          );
        }
      })
      .catch(() => {});

    // 初始状态已送达 = 这条启动阶段流结束（webview 侧的 setInitialState 也会
    // 自己清一次；这里清的是宿主缓存，别让下一个挂载的面板看到过期的文案）。
    clearStartupStageText();
  }

  private async handleSlashCommandsRequest(
    filterText: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      // 宿主本地命令不在这里维护：服务端有一张按入口过滤的表，`vscode` 就是
      // 本入口的标识（spec ui/slash-commands.md「弹窗里的宿主命令只有一份表」）。
      const allCommands = await session.getSlashCommands();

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
        // 宿主本地命令的选中即执行也由服务端下发（同一个字段）。
        ...(command.runOnSelect ? { runOnSelect: true } : {}),
        // 参数提示：选中命令后画在它后面的灰字（见 spec
        // commands/slash-commands.md「命令的作者能给出参数提示」）。
        ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
      }));
      this.context.postMessage(
        {
          command: "slashCommandsResponse",
          commands: commands,
        },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error(`获取 ${viewType} 指令失败:`, error);
      this.context.postMessage(
        {
          command: "slashCommandsError",
          error: "获取指令失败: " + error,
        },
        viewType,
        windowId,
      );
    }
  }

  /**
   * /plan command (spec plan-mode.md):
   * - Outside plan mode: switch to plan mode; with a description (and not the
   *   removed `/plan open`), immediately start the plan query.
   * - Inside plan mode: fetch the current plan file via the stdio getPlanFile
   *   RPC and open it in the plan-preview panel (claudePlanPreview equivalent).
   */
  private async handlePlanCommand(
    args?: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    const agent = session.agent;
    if (!agent) return;

    const description = args?.trim() ?? "";
    const wantsOpen = description.split(/\s+/)[0] === "open";
    try {
      if (agent.getPermissionMode() !== "plan") {
        await agent.setPermissionMode("plan");
        if (description && !wantsOpen) {
          await agent.sendMessage(description);
          return;
        }
        // Bare /plan outside plan mode: mode switched; the plan-preview panel
        // opens on its own once ExitPlanMode delivers content.
        return;
      }

      // Already in plan mode — display the current plan file contents.
      const planFile = await agent.getPlanFile();
      if (planFile?.content) {
        this.context.openPlanPreview(
          `plan_${viewType || "tab"}_${windowId || "sidebar"}`,
          planFile.content,
        );
      }
    } catch (error) {
      console.error("执行 /plan 失败:", error);
      vscode.window.showErrorMessage("执行 /plan 失败: " + error);
    }
  }

  /**
   * AGENTS.md settings UI: fetch the user-level (~/.wave/AGENTS.md),
   * project-level (<workdir>/AGENTS.md) or personal (<workdir>/AGENTS.local.md)
   * memory file content via the stdio getAgentsContent RPC.
   *
   * Chat-webview entry: the session id of *this* view's chat session rides along
   * on the RPC envelope so the CLI answers through that session's live agent
   * (spec memory-management 场景 3).
   */
  private async handleGetAgentsContent(
    scope: "user" | "project" | "local",
    workdir: string | undefined,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    try {
      const result = (await this.utilityClient.request(
        "getAgentsContent",
        {
          scope,
          workdir,
        },
        this.context.getChatSession(viewType || "tab", windowId).agent
          ?.sessionId,
      )) as AgentsContentReadResult;
      this.context.postMessage(
        this.agentsContentReply(scope, result),
        viewType,
        windowId,
      );
    } catch (error) {
      console.error("获取 AGENTS.md 内容失败:", error);
      this.context.postMessage(
        this.agentsContentFailureReply(scope, error),
        viewType,
        windowId,
      );
    }
  }

  /**
   * AGENTS.md settings UI: persist user/project/personal content via the stdio
   * setAgentsContent RPC.
   *
   * Chat-webview entry: the session id rides along on the envelope so the CLI
   * writes through the live agent and clears its memory cache — otherwise the
   * running session keeps injecting the old content (spec 场景 3).
   */
  private async handleSetAgentsContent(
    scope: "user" | "project" | "local",
    content: string,
    workdir: string | undefined,
    expectedHash?: string | null,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    try {
      const result = (await this.utilityClient.request(
        "setAgentsContent",
        {
          scope,
          content,
          workdir,
          // 并发令牌原样透传（spec 场景 12/13）：字符串 = 编辑时读到的 hash，
          // `null` = 编辑时文件还不存在，省略 = 不校验。宿主不重算也不改判。
          ...(expectedHash !== undefined ? { expectedHash } : {}),
        },
        this.context.getChatSession(viewType || "tab", windowId).agent
          ?.sessionId,
      )) as AgentsContentWriteResult | undefined;
      // AGENTS.md 保存结果经宿主原生通知提示（spec「设置页反馈语义」）
      this.reportAgentsContentSave(result);
      this.context.postMessage(
        this.agentsContentSavedReply(scope, result),
        viewType,
        windowId,
      );
    } catch (error) {
      console.error("保存 AGENTS.md 失败:", error);
      const message = error instanceof Error ? error.message : String(error);
      vscode.window.showErrorMessage(`保存失败：${message}`);
      this.context.postMessage(
        {
          command: "agentsContentSaved",
          scope,
          ok: false,
          error: String(error),
        },
        viewType,
        windowId,
      );
    }
  }

  private async handleGetAuthStatus(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    try {
      const result = (await this.utilityClient.request("getAuthStatus")) as {
        isAuthenticated: boolean;
        credential?: AccountCredential;
        user: { id: string; email?: string } | undefined;
        serverUrl: string;
      };
      this.context.postMessage(
        {
          command: "authStatusResponse",
          isAuthenticated: result.isAuthenticated,
          credential: result.credential,
          user: result.user,
          serverUrl: result.serverUrl,
        },
        viewType,
        windowId,
      );
      this.context.postMessage(
        {
          command: "configurationResponse",
          configurationData: await this.configService.loadConfiguration(),
        },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error("获取认证状态失败:", error);
      this.context.postMessage(
        {
          command: "authStatusResponse",
          isAuthenticated: false,
          user: null,
        },
        viewType,
        windowId,
      );
    }
  }

  private async handleLogin(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    try {
      // authUrl notification is handled by ChatProvider (opens browser via vscode.env.openExternal)
      const result = (await this.utilityClient.request("login")) as {
        user: { id: string; email?: string } | undefined;
      };

      this.context.postMessage(
        {
          command: "loginResponse",
          success: true,
          user: result.user,
        },
        viewType,
        windowId,
      );

      // After successful login, reinitialize all sessions to pick up SSO config
      this.context.updateAllSessionsConfig();
    } catch (error) {
      console.error("登录失败:", error);
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      // 登录失败原本只有回包、而 webview 只处理 success，失败对用户完全静默；
      // 这里补一条编辑器错误通知。只取原因首行并截断——RPC 错误常带整段堆栈，
      // 弹窗里塞进去读不完。
      const reason = errorMessage.split("\n")[0].trim() || "未知错误";
      void vscode.window.showErrorMessage(
        `登录失败：${reason.length > 200 ? `${reason.slice(0, 200)}…` : reason}`,
      );
      this.context.postMessage(
        {
          command: "loginResponse",
          success: false,
          error: errorMessage,
        },
        viewType,
        windowId,
      );
    }
  }

  private async handleLogout(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    try {
      await this.utilityClient.request("logout");

      this.context.postMessage(
        {
          command: "logoutResponse",
          success: true,
        },
        viewType,
        windowId,
      );

      // After logout, reinitialize all sessions to revert to direct LLM mode
      this.context.updateAllSessionsConfig();
    } catch (error) {
      console.error("登出失败:", error);
      this.context.postMessage(
        {
          command: "logoutResponse",
          success: false,
          error: String(error),
        },
        viewType,
        windowId,
      );
    }
  }

  private async handleGetStatus(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    const config = await this.configService.loadConfiguration();
    const version = this.context.getVersion();

    this.context.postMessage(
      {
        command: "statusResponse",
        version,
        sessionId: session.sessionId || "",
        // Session root (initialize-time cwd), not the subdir the agent
        // bash-cd'd into — matches where @file search is anchored.
        workdir:
          session.agent?.sessionCwd || session.agent?.currentWorkdir || "",
        configurationData: config,
      },
      viewType,
      windowId,
    );
  }

  /**
   * `/context` 面板的取数：转发**本会话** agent 算出的构成（本地估算 + 上次
   * 响应的实测总量），失败时回 `error` 让面板显示失败并可重试，而不是给一份
   * 空数据把 0% 画成「你的上下文是空的」。
   */
  private async handleGetContextBreakdown(
    requestId: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      const agent = session.agent;
      if (!agent) throw new Error("No active session");
      const breakdown = await agent.getContextBreakdown();
      this.context.postMessage(
        { command: "contextBreakdownResponse", requestId, breakdown },
        viewType,
        windowId,
      );
    } catch (error) {
      this.context.postMessage(
        {
          command: "contextBreakdownResponse",
          requestId,
          error: error instanceof Error ? error.message : String(error),
        },
        viewType,
        windowId,
      );
    }
  }

  private async handleGetMcpServers(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    const servers = await session.getMcpServers();
    this.context.postMessage(
      {
        command: "mcpServersResponse",
        servers,
      },
      viewType,
      windowId,
    );
  }

  private async handleGetMcpConfigPaths(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    this.context.postMessage(
      {
        command: "mcpConfigPathsResponse",
        userPath: await session.getUserMcpConfigPath(),
        projectPath: await session.getProjectMcpConfigPath(),
      },
      viewType,
      windowId,
    );
  }

  private async handleRemoveMcpServer(
    scope: "user" | "project",
    serverName: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      const success = await session.removeMcpServer(scope, serverName);
      if (success) {
        vscode.window.showInformationMessage(
          `已移除 MCP 服务器「${serverName}」`,
        );
      } else {
        // agent 缺失时 ChatSession 静默返回 false（spec「设置页反馈语义」）
        vscode.window.showErrorMessage(
          `移除 MCP 服务器失败: 未找到服务器「${serverName}」或智能体未初始化`,
        );
      }
    } catch (error) {
      console.error("移除 MCP 服务器失败:", error);
      vscode.window.showErrorMessage("移除 MCP 服务器失败: " + error);
    }
  }

  private async handleDeleteSkill(
    name: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      const success = await session.deleteSkill(name);
      if (success) {
        vscode.window.showInformationMessage(`已删除技能「${name}」`);
      } else {
        vscode.window.showErrorMessage(
          `删除技能失败: 未找到技能「${name}」或智能体未初始化`,
        );
      }
    } catch (error) {
      console.error("删除技能失败:", error);
      vscode.window.showErrorMessage("删除技能失败: " + error);
    }
  }

  private async handleDeleteSubagent(
    name: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      const success = await session.deleteSubagent(name);
      if (success) {
        vscode.window.showInformationMessage(`已删除子代理「${name}」`);
      } else {
        vscode.window.showErrorMessage(
          `删除子代理失败: 未找到子代理「${name}」或智能体未初始化`,
        );
      }
    } catch (error) {
      console.error("删除子代理失败:", error);
      vscode.window.showErrorMessage("删除子代理失败: " + error);
    }
  }

  private async handleGetHooksByScope(
    scope: "user" | "project" | "plugin",
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    const { hooks, configPath } = await session.getHooksByScope(scope);
    this.context.postMessage(
      {
        command: "hooksResponse",
        // 归属键：请求 scope 恒回带（webview 切 Tab 过期即弃）
        scope,
        hooks,
        // 钩子所在 settings.json 的绝对路径（GUI「编辑」打开文件用）
        configPath,
      },
      viewType,
      windowId,
    );
  }

  private async handleDeleteHook(
    scope: "user" | "project",
    hookName: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    // ChatSession.deleteHook 在无 agent 时静默返回（spec「设置页反馈语义」要求
    // 写操作需要 live agent，缺少 agent 必须显式失败提示）
    if (!session.agent) {
      vscode.window.showErrorMessage("删除钩子失败: 智能体未初始化");
      return;
    }
    try {
      await session.deleteHook(scope, hookName);
      vscode.window.showInformationMessage(`已删除钩子「${hookName}」`);
      const { hooks, configPath } = await session.getHooksByScope(scope);
      this.context.postMessage(
        {
          command: "hooksResponse",
          // 归属键：请求 scope 恒回带（同 handleGetHooksByScope）
          scope,
          hooks,
          configPath,
        },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error("删除钩子失败:", error);
      vscode.window.showErrorMessage("删除钩子失败: " + error);
    }
  }

  private async handleGetSubagentConfigurations(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    const configurations = await session.getSubagentConfigurations();
    this.context.postMessage(
      {
        command: "subagentConfigurationsResponse",
        configurations,
      },
      viewType,
      windowId,
    );
  }

  private async handleGetSkillMetadata(
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    const skills = await session.getSkillMetadata();
    this.context.postMessage(
      {
        command: "skillMetadataResponse",
        skills,
      },
      viewType,
      windowId,
    );
  }

  private async handleConnectMcpServer(
    serverName: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      const success = await session.connectMcpServer(serverName);
      // SDK's onMcpServersChange callback will push the updated state to frontend
      if (success) {
        vscode.window.showInformationMessage(
          `MCP 服务器 "${serverName}" 连接请求已发送`,
        );
      }
    } catch (error) {
      console.error("连接 MCP 服务器失败:", error);
      vscode.window.showErrorMessage("连接 MCP 服务器失败: " + error);
    }
  }

  /**
   * The user pasted the redirect URL back into the panel.
   *
   * The failure is shown in the webview (via `mcpServersResponse`, whose `auth`
   * field carries the reason) *and* as an editor toast: the panel's paste box has
   * to say "that did not work" without the list round-trip being the only witness.
   */
  private async handleCompleteMcpAuthorization(
    serverName: string,
    value: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      const result = await session.completeMcpAuthorization(serverName, value);
      if (!result.ok && result.error) {
        vscode.window.showErrorMessage(`授权未完成：${result.error}`);
      }
      const servers = await session.getMcpServers();
      this.context.postMessage(
        { command: "mcpServersResponse", servers },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error("完成 MCP 授权失败:", error);
      vscode.window.showErrorMessage("完成 MCP 授权失败: " + error);
    }
  }

  private async handleReauthorizeMcpServer(
    serverName: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      await session.reauthorizeMcpServer(serverName);
      const servers = await session.getMcpServers();
      this.context.postMessage(
        { command: "mcpServersResponse", servers },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error("重新授权 MCP 服务器失败:", error);
      vscode.window.showErrorMessage("重新授权 MCP 服务器失败: " + error);
    }
  }

  private async handleClearMcpAuthorization(
    serverName: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      const result = await session.clearMcpAuthorization(serverName);
      // The honest sentence, chosen by what the server actually confirmed: only
      // `revoked` earns 撤销 (see `McpManager.clearAuthorization`).
      const message = !result.ok
        ? `清除 MCP 授权失败：${result.error ?? "未知错误"}`
        : result.revoked
          ? `已清除 MCP 服务器 "${serverName}" 的授权，并在授权服务器上撤销了它`
          : (result.note ??
            `已清除 MCP 服务器 "${serverName}" 在本机的授权凭据`);
      if (result.ok) vscode.window.showInformationMessage(message);
      else vscode.window.showErrorMessage(message);
      const servers = await session.getMcpServers();
      this.context.postMessage(
        { command: "mcpServersResponse", servers },
        viewType,
        windowId,
      );
    } catch (error) {
      console.error("清除 MCP 授权失败:", error);
      vscode.window.showErrorMessage("清除 MCP 授权失败: " + error);
    }
  }

  private async handleDisconnectMcpServer(
    serverName: string,
    viewType?: "sidebar" | "tab" | "window",
    windowId?: string,
  ) {
    const session = this.context.getChatSession(viewType || "tab", windowId);
    try {
      const success = await session.disconnectMcpServer(serverName);
      // Refresh the list regardless of the return value: the SDK's
      // onMcpServersChange push may not fire on every path (early return /
      // teardown error), and without it the webview「断开中…」spinner never
      // settles. Mirrors the removeMcpServer handler below.
      const servers = await session.getMcpServers();
      this.context.postMessage(
        { command: "mcpServersResponse", servers },
        viewType,
        windowId,
      );
      if (success) {
        vscode.window.showInformationMessage(
          `MCP 服务器 "${serverName}" 已断开`,
        );
      }
    } catch (error) {
      console.error("断开 MCP 服务器失败:", error);
      vscode.window.showErrorMessage("断开 MCP 服务器失败: " + error);
    }
  }
}
