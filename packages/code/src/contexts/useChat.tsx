import React, {
  createContext,
  useContext,
  useCallback,
  useMemo,
  useReducer,
  useRef,
  useEffect,
  useState,
} from "react";
import { useInput, useStdout } from "ink";
import { useAppConfig } from "./useAppConfig.js";
import {
  useRemoteControl,
  type RemoteControlApi,
} from "../hooks/useRemoteControl.js";
import type {
  Message,
  MessageBlock,
  McpServerStatus,
  McpOAuthClearResult,
  BackgroundTask,
  Task,
  SlashCommand,
  SubagentConfiguration,
  SkillMetadata,
  HookEventConfig,
  PermissionDecision,
  PermissionMode,
  QueuedMessage,
  WorkflowRun,
  ToolBlockUpdateCallbackParams,
  RewindCheckpoint,
  ModPanelUpdatePayload,
  ModStatusPayload,
  ModToastPayload,
  ModRasterBlitRequest,
  ModPanelRenderResult,
  ModBandRenderResult,
  ModPaneLayout,
  ModPanelScrollRequest,
  TranscriptExportStats,
} from "wave-agent-sdk";
import {
  Agent,
  AgentCallbacks,
  type ToolPermissionContext,
  type WorktreeSession,
  OPERATION_CANCELLED_BY_USER,
  extractLatestTotalTokens,
  PLUGIN_CHANGE_PENDING_MESSAGE,
  PLUGIN_RELOADED_MESSAGE,
  readUserPreferenceView,
  onHostNotice,
  buildExportFilename,
  describeTranscriptUnavailable,
  ensureTxtExtension,
  TranscriptUnavailableError,
} from "wave-agent-sdk";
import { isFocusViewMode } from "wave-agent-sdk/constants";
import { logger } from "../utils/logger.js";
import { displayUsageSummary } from "../utils/usageSummary.js";
import { formatContextBreakdown } from "../utils/formatContextBreakdown.js";
import { renderTranscriptPlainText } from "../utils/exportRenderer.js";
import { setClipboardText } from "../utils/clipboard.js";
import { expandLongTextPlaceholders } from "../managers/inputHandlers.js";
import {
  rasterCanvasKey,
  resolveModRasterBlit,
  type ModRasterFrame,
} from "../components/mods/ModRaster.js";
import { remoteNotifications } from "../remote/remoteNotifications.js";
import type { RemoteNotify } from "../remote/remoteNotifications.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { BaseAppProps } from "../types.js";

// Main Chat Context
export interface PlanViewData {
  path?: string;
  content?: string;
  message?: string;
}

/** `/export` 浮层要显示的东西（正文不在里面：它渲染一次后放在 ref 里复用）。 */
export interface ExportDialogData {
  defaultFilename: string;
  stats: TranscriptExportStats;
}

/** 一条待确认的权限请求（`showConfirmation` 入队的形状）。 */
interface PendingConfirmation {
  requestId: string;
  toolName: string;
  toolInput?: Record<string, unknown>;
  suggestedPrefix?: string;
  hidePersistentOption?: boolean;
  outsideSafeZoneDirectory?: string;
  planContent?: string;
  permissionMode?: PermissionMode;
  warning?: string;
  resolver: (decision: PermissionDecision) => void;
  reject: () => void;
}

/** 确认对话框的队列：`current` 是屏幕上那一条，`queue` 是等着的一条条。 */
interface ConfirmationQueueState {
  current: PendingConfirmation | null;
  queue: PendingConfirmation[];
}

type ConfirmationQueueAction =
  | { type: "enqueue"; item: PendingConfirmation }
  /** 当前这条答完了（或用户关掉了）：丢掉它，队列里还有就直接顶上。 */
  | { type: "settle" };

const EMPTY_CONFIRMATION_QUEUE: ConfirmationQueueState = {
  current: null,
  queue: [],
};

/** 没有在显示的那一条时，从队头补上（队列空则保持不变）。 */
function withCurrentFilled(
  state: ConfirmationQueueState,
): ConfirmationQueueState {
  if (state.current || state.queue.length === 0) return state;
  const [next, ...rest] = state.queue;
  return { current: next, queue: rest };
}

/**
 * 谁该在屏幕上只有这一个判据：`current` 非空就是它，空了就从队头取下一个。
 *
 * 推进放在 reducer 里（纯函数、一次提交）：以前是「hide 把三个 state 置空 →
 * effect 里再 setState 开下一条」，两次提交之间有一帧一个对话框都没有，而且那
 * 个 effect 每次渲染都会重跑一遍（`processNextConfirmation` 的依赖一直在变）。
 */
function confirmationQueueReducer(
  state: ConfirmationQueueState,
  action: ConfirmationQueueAction,
): ConfirmationQueueState {
  switch (action.type) {
    case "enqueue":
      // 屏幕上那条还没答完就先排队；没有在显示的，这一条立刻顶上去。
      return withCurrentFilled({
        current: state.current,
        queue: [...state.queue, action.item],
      });
    case "settle":
      // 没有在显示的确认时无事可做（重复 settle 不该换出一个新对象）。
      if (!state.current) return state;
      return withCurrentFilled({ current: null, queue: state.queue });
  }
}

export interface ChatContextType {
  messages: Message[];
  isLoading: boolean;
  isCommandRunning: boolean;
  isCompacting: boolean;
  /** Accumulated streaming text from the compaction fork, shown as the
   * last-30-chars tail on the CLI compacting loading indicator. */
  compactionStream: string;
  // Message display state
  isExpanded: boolean;
  /**
   * 聚焦视图（spec ui/focus-view.md 场景 1）：回答的每一段都留在屏幕上，夹在
   * 段与段之间的过程各折成一行。
   *
   * 初值来自 settings.json 顶层 `viewMode`（持久默认，与设置页那颗开关同一键）；
   * `/focus on|off` 只在**本会话**上覆盖它，不落盘。
   */
  focusView: boolean;
  /** `/focus [on|off]`：本会话的聚焦视图开关（裸命令取反），不写 settings。 */
  toggleFocusView: (args?: string) => void;
  /**
   * 减少动效（settings.json 顶层 `prefersReducedMotion`，spec ui/focus-view.md
   * 场景 11）：为真时状态行的动效退化成静止/慢速明暗 —— 雪花不轮转、进行态那行
   * 文案不扫光。启动时读一次，与 `viewMode` 同一层语义；终端读不到系统的「减少
   * 动效」，只能由这个键决定（webview 那一端跟系统设置走 CSS）。
   */
  prefersReducedMotion: boolean;
  isTaskListVisible: boolean;
  setIsTaskListVisible: (visible: boolean) => void;
  // True while the /btw side-question overlay is on display
  isBtwActive: boolean;
  setIsBtwActive: (active: boolean) => void;
  queuedMessages: QueuedMessage[];
  // AI functionality
  sessionId: string;
  sendMessage: (
    content: string,
    images?: Array<{ path: string; mimeType: string }>,
    longTextMap?: Record<string, string>,
  ) => Promise<void>;
  askBtw: (
    question: string,
    abortSignal?: AbortSignal,
    onContent?: (content: string) => void,
  ) => Promise<string>;
  clearMessages: () => Promise<void>;
  compact: (instructions?: string) => Promise<void>;
  /**
   * Append a read-only report of the context window's composition (`/context`).
   * UI-only: the report is never sent to the model.
   */
  showContextBreakdown: () => Promise<void>;
  /**
   * Set the current session's custom title (`/rename <title>`). A blank title
   * only prints the usage hint — no AI-generated titles (spec: session-management.md).
   */
  renameSession: (args?: string) => Promise<void>;
  /**
   * Copy this conversation into a new session and switch to it (`/branch`).
   * The original is left untouched; an empty conversation is a no-op
   * (spec: commands/branch-command.md).
   */
  branchSession: (args?: string) => Promise<void>;
  /**
   * Switch to another conversation in-process (`/resume`). Pass `resumeWorkdir`
   * when the target session lives in a sibling worktree of the same repo — the
   * session then moves into that directory too.
   */
  resumeSession: (sessionId: string, resumeWorkdir?: string) => Promise<void>;
  abortMessage: () => void;
  recallQueuedMessage: () => QueuedMessage | null;
  removeQueuedMessageById: (id: string) => boolean;
  latestTotalTokens: number;
  contextWindow: number;
  maxOutputTokens: number;
  // Model functionality
  currentModel: string;
  configuredModels: string[];
  getConfiguredModels: () => string[];
  setModel: (model: string) => void;
  // MCP functionality
  mcpServers: McpServerStatus[];
  connectMcpServer: (serverName: string) => Promise<boolean>;
  disconnectMcpServer: (serverName: string) => Promise<boolean>;
  /** Stop and dial again (the panel's `Reconnect`). */
  reconnectMcpServer: (serverName: string) => Promise<boolean>;
  /** Switch a server on/off for good, writing `disabled` into its config. */
  setMcpServerEnabled: (
    serverName: string,
    enabled: boolean,
  ) => Promise<{ ok: boolean; error?: string }>;
  /** Authenticate / re-authenticate: forget the stored token, start a flow. */
  reauthorizeMcpServer: (serverName: string) => Promise<boolean>;
  /** Finish a running flow with a pasted callback URL (or a bare code). */
  completeMcpAuthorization: (
    serverName: string,
    value: string,
  ) => Promise<boolean>;
  /** Revoke where possible, then delete this machine's copy. */
  clearMcpAuthorization: (serverName: string) => Promise<McpOAuthClearResult>;
  // Background tasks
  backgroundTasks: BackgroundTask[];
  // Workflow runs
  workflowRuns: WorkflowRun[];
  getWorkflowAgentActivity: (runId: string, agentIndex: number) => string;
  saveWorkflowScript: (
    runId: string,
    options: { name: string; scope: "project" | "user"; overwrite?: boolean },
  ) => Promise<{ name: string; path: string }>;
  // Tasks
  tasks: Task[];
  getBackgroundTaskOutput: (taskId: string) => {
    stdout: string;
    stderr: string;
    status: string;
    outputPath?: string;
  } | null;
  stopBackgroundTask: (taskId: string) => boolean;
  // Slash Command functionality
  slashCommands: SlashCommand[];
  hasSlashCommand: (commandId: string) => boolean;
  // Agent definitions (for /agents overlay)
  agentDefinitions: SubagentConfiguration[];
  // Skill metadata (for /skills overlay)
  skills: SkillMetadata[];
  // Hook configs per scope (for /hooks overlay)
  hooks: Partial<
    Record<"user" | "project" | "plugin", Record<string, HookEventConfig[]>>
  >;
  // Permission functionality
  permissionMode: PermissionMode;
  setPermissionMode: (mode: PermissionMode) => void;
  /**
   * Remote control for **this** foreground session. The process the user is
   * typing in is the one that dials out — not the daemon, which cannot reach a
   * session that only exists here.
   */
  remoteControl: RemoteControlApi;
  // /plan overlay state + handler
  planView: PlanViewData | null;
  setPlanView: (view: PlanViewData | null) => void;
  handlePlanCommand: (args?: string) => Promise<void>;
  /**
   * `/export`（spec commands/export-command.md）：把当前会话的转录渲染成纯文本。
   * 带 `args` 时直接写文件、跳过选择浮层（对齐 Claude Code 的 `/export <filename>`）。
   * 转录读不到时只在会话里追一条消息，不打开浮层。
   */
  exportTranscript: (args?: string) => Promise<void>;
  /** 浮层数据：正文已经在 `exportTranscript` 里渲染好，这里只带默认名与统计。 */
  exportDialog: ExportDialogData | null;
  copyExportToClipboard: () => Promise<void>;
  saveExportToFile: (filename: string) => Promise<void>;
  closeExportDialog: () => void;
  // Permission confirmation state
  isConfirmationVisible: boolean;
  hasPendingConfirmations: boolean;
  confirmingTool?: {
    name: string;
    input?: Record<string, unknown>;
    suggestedPrefix?: string;
    hidePersistentOption?: boolean;
    outsideSafeZoneDirectory?: string;
    planContent?: string;
    permissionMode?: PermissionMode;
    warning?: string;
  };
  showConfirmation: (
    toolName: string,
    toolInput?: Record<string, unknown>,
    suggestedPrefix?: string,
    hidePersistentOption?: boolean,
    planContent?: string,
    permissionMode?: PermissionMode,
    warning?: string,
    outsideSafeZoneDirectory?: string,
  ) => Promise<PermissionDecision>;
  hideConfirmation: () => void;
  handleConfirmationDecision: (decision: PermissionDecision) => void;
  handleConfirmationCancel: () => void;
  // Background current task
  backgroundCurrentTask: () => void;
  // Remount functionality
  remountKey: number;
  forceRemount: (options?: { preserveScrollback?: boolean }) => void;
  // Rewind functionality
  handleRewindSelect: (index: number) => Promise<void>;
  /** `/rewind` 的检查点表：SDK 扫转录投影，CLI 不留整条线程。 */
  getRewindCheckpoints: () => Promise<RewindCheckpoint[]>;
  // Status metadata
  getGatewayConfig: () => import("wave-agent-sdk").GatewayConfig;
  getModelConfig: () => import("wave-agent-sdk").ModelConfig;
  workingDirectory: string;
  version?: string;
  workdir?: string;
  // Plugin in-place reload (docs/specs/ecosystem/plugin.md「插件变更的就地重载」)
  reloadPlugins: () => Promise<void>;
  notifyPluginChange: () => void;
  hint: string | null;
  // Plugin MODS（spec `ecosystem/plugin-mods.md`「终端形态」）：面板活在会话里，
  // 树由 surface 每帧自己拉（宿主不推树），交互经 `sendModPanelEvent` 回到 mod。
  /** 当前登记的面板（只有元信息，没有树）。 */
  modPanes: import("wave-agent-sdk").ModPanelUpdatePayload[];
  /** 哪个面板拿到了键盘（`null` = 键盘在输入框里）。 */
  modFocusPaneId: string | null;
  setModFocusPaneId: (paneId: string | null) => void;
  /** 每帧都在的常驻状态行（`$.ui.status`），左侧是插件名。 */
  modStatuses: import("wave-agent-sdk").ModStatusPayload[];
  /** 短暂提示（`$.ui.toast`），到点自己消失。 */
  modToasts: import("wave-agent-sdk").ModToastPayload[];
  /**
   * 已经收到的 `$.ui.blit` 帧（spec「画一张 cell 画布」），键是
   * `rasterCanvasKey(站点实例, 元素 key)` —— 树里的 `Raster` 自己来取最新那份。
   */
  modRasterFrames: Record<string, ModRasterFrame>;
  /** 上报这一端摊开的是哪个面板、键盘在哪个（`$.ui.panes()` 的 `isShown` / `isFocused`）。 */
  reportModPaneView: (
    shown: import("wave-agent-sdk").ModPaneRef | null,
    focused: import("wave-agent-sdk").ModPaneRef | null,
  ) => void;
  renderModPanel: (
    modId: string,
    paneId: string,
    layout?: import("wave-agent-sdk").ModPaneLayout,
  ) => Promise<import("wave-agent-sdk").ModPanelRenderResult>;
  renderModBand: () => Promise<import("wave-agent-sdk").ModBandRenderResult[]>;
  /**
   * 输入框那行提示（`PromptHint` 站点）：把「有没有草稿、是不是正在跑」报给
   * mod，拿它给的一行文本；空串是「这行不显示」。
   */
  renderModPromptHint: (props: {
    isDraft: boolean;
    isWorking: boolean;
  }) => Promise<string>;
  /**
   * 把面板里的一次交互交回给 mod。返回值只有 `focus` 与 `close` 用得上：插件接
   * 没接这一下方向键、接到哪个控件（spec「`ui.focus`：方向键先问 mod」），以及
   * 它拦不拦这次关闭（spec「`ui.close`：mod 能拦下关闭」）。
   */
  sendModPanelEvent: (
    modId: string,
    paneId: string,
    kind: "press" | "input" | "select" | "focus" | "close" | "scroll",
    key: string,
    value?: string,
    scroll?: import("wave-agent-sdk").ModPanelScrollRequest,
  ) => Promise<Partial<import("wave-agent-sdk").ModPanelEventResult>>;
}

const ChatContext = createContext<ChatContextType | null>(null);

/**
 * Handoff for the agent teardown that React unmount can only *start*.
 *
 * A React effect cleanup is synchronous: it cannot await `Agent.destroy()`,
 * whose teardown (bash process trees, MCP children, LSP, async work drain) is
 * async. `cli.tsx` used to call `process.exit(0)` the moment `waitUntilExit()`
 * resolved, which cut that teardown short — the detached bash process group
 * never received its SIGTERM and survived as an orphan. The promise is parked
 * here so the exit path can await it before exiting.
 */
let pendingAgentDestroy: Promise<void> | null = null;

/** The in-flight teardown started by the unmount cleanup, if any. */
export function getPendingAgentDestroy(): Promise<void> | null {
  return pendingAgentDestroy;
}

export const useChat = () => {
  const context = useContext(ChatContext);
  if (!context) {
    throw new Error("useChat must be used within ChatProvider");
  }
  return context;
};

export interface ChatProviderProps extends BaseAppProps {
  children: React.ReactNode;
}

interface StreamingUpdateParams {
  messageId: string;
  chunk: string;
  stage: "streaming" | "end";
}

/**
 * Snapshot a SDK message for consumer state. The SDK mutates its internal
 * message blocks in-place BEFORE firing the delta callback (it writes the full
 * accumulated value to the shared block, then computes the chunk delta by
 * slicing the new value). A consumer that pushed the SDK message object by
 * live reference would read the already-updated block and append the delta
 * again — the first delta is double-counted ("LetLet me think..."), affecting
 * reasoning and text content alike. See docs/specs/core/stream-content-updates.md.
 * The clone must be at least one layer deep (message + blocks) so the in-place
 * block mutation never leaks into consumer state.
 *
 * IMPORTANT: the caller must invoke this EAGERLY at callback time and capture
 * the result before scheduling any state update. React batches setState calls
 * that happen in the same synchronous tick and runs the updater functions only
 * at flush time — after the SDK has already written the first chunk into the
 * shared message. A snapshot evaluated inside the updater (lazily) would copy
 * the post-mutation blocks, and the first delta append would then double-count
 * the first word ("HelloHello") whenever `onAssistantMessageAdded` and the
 * first delta callback land in the same batch.
 */
const snapshotMessage = (message: Message): Message => ({
  ...message,
  blocks: message.blocks.map((block) => ({ ...block })),
});

/**
 * Pure updater: appends a text-content delta to the target message's text
 * block (creating it on first delta), applying the stage signal.
 */
const applyContentDelta = (
  prev: Message[],
  params: StreamingUpdateParams,
): Message[] => {
  const { messageId, chunk, stage } = params;
  return prev.map((m) => {
    if (m.id !== messageId) return m;
    const textBlockIndex = m.blocks.findIndex((b) => b.type === "text");
    if (textBlockIndex === -1) {
      return {
        ...m,
        blocks: [...m.blocks, { type: "text", content: chunk, stage }],
      };
    }
    return {
      ...m,
      blocks: m.blocks.map((b, idx) =>
        idx === textBlockIndex && b.type === "text"
          ? {
              ...b,
              content: (b.content || "") + chunk,
              stage,
            }
          : b,
      ),
    };
  });
};

/**
 * Pure updater: appends a reasoning delta to the target message's reasoning
 * block (creating it on first delta), applying the stage signal.
 */
const applyReasoningDelta = (
  prev: Message[],
  params: StreamingUpdateParams,
): Message[] => {
  const { messageId, chunk, stage } = params;
  return prev.map((m) => {
    if (m.id !== messageId) return m;
    const reasoningBlockIndex = m.blocks.findIndex(
      (b) => b.type === "reasoning",
    );
    if (reasoningBlockIndex === -1) {
      return {
        ...m,
        blocks: [...m.blocks, { type: "reasoning", content: chunk, stage }],
      };
    }
    return {
      ...m,
      blocks: m.blocks.map((b, idx) =>
        idx === reasoningBlockIndex && b.type === "reasoning"
          ? {
              ...b,
              content: (b.content || "") + chunk,
              stage,
            }
          : b,
      ),
    };
  });
};

/**
 * Pure updater: applies a tool block update. Streaming carries only the
 * `parametersChunk` delta, appended to the accumulated parameters;
 * start/running/end carry the authoritative value and replace wholesale.
 */
const applyToolBlockUpdate = (
  prev: Message[],
  params: ToolBlockUpdateCallbackParams,
): Message[] => {
  const { messageId, id: toolBlockId, parametersChunk, ...updates } = params;
  return prev.map((m) => {
    if (m.id !== messageId) return m;
    const toolBlockIndex = m.blocks.findIndex(
      (b) => b.type === "tool" && b.id === toolBlockId,
    );
    if (toolBlockIndex === -1) {
      return {
        ...m,
        blocks: [
          ...m.blocks,
          {
            type: "tool",
            id: toolBlockId,
            name: updates.name || "",
            stage: updates.stage || "start",
            parameters: (updates.parameters || "") + (parametersChunk || ""),
            result: updates.result || "",
            ...updates,
          },
        ],
      };
    }
    return {
      ...m,
      blocks: m.blocks.map((b, idx) =>
        idx === toolBlockIndex && b.type === "tool"
          ? {
              ...b,
              ...updates,
              parameters: parametersChunk
                ? (b.parameters || "") + parametersChunk
                : updates.parameters !== undefined
                  ? updates.parameters
                  : b.parameters,
            }
          : b,
      ),
    };
  });
};

/**
 * Append a block to the last message — only when it is an assistant message
 * (the current turn's in-flight reply). If the last message is a user message,
 * the block belongs BELOW it: create a new assistant message instead of
 * polluting the stale assistant from an earlier turn. Same rule the webview
 * reducer applies (APPEND_NOTICE_BLOCK).
 *
 * Both the error and the system line use this: the SDK appends them to the
 * same place (`appendBlockToLastAssistant`), so the CLI must not invent a
 * second placement rule.
 */
const appendBlockToLastAssistant = (
  prev: Message[],
  block: MessageBlock,
): Message[] => {
  const last = prev[prev.length - 1];
  if (last && last.role === "assistant") {
    return prev.map((m, idx) =>
      idx === prev.length - 1 ? { ...m, blocks: [...m.blocks, block] } : m,
    );
  }
  return [
    ...prev,
    {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
      role: "assistant",
      timestamp: new Date().toISOString(),
      blocks: [block],
    },
  ];
};

export const ChatProvider: React.FC<ChatProviderProps> = ({
  children,
  bypassPermissions,
  permissionMode: initialPermissionMode,
  pluginDirs,
  skillsSources,
  tools,
  allowedTools,
  disallowedTools,
  workdir,
  worktreeSession,
  originalCwd,
  version,
  model,
  mcpServers,
  onClearOutput,
}) => {
  const { restoreSessionId, continueLastSession } = useAppConfig();
  const { stdout } = useStdout();

  // Message Display State
  const [isExpanded, setIsExpanded] = useState(false);

  // 聚焦视图（spec ui/focus-view.md 场景 1）。两层，别把它们混成一颗状态：
  //  - **持久默认**来自 settings.json 顶层 `viewMode`（设置页那颗开关写它，四端
  //    读同一份用户级文件），启动时读一次；
  //  - `/focus on|off` 只覆盖**这个进程里的当前会话**，不写盘 —— 对齐 CC（命令写
  //    会话级 flag，`viewMode` 只是「启动时的默认视图」）。所以敲完 /focus 之后
  //    设置页那一行不变，这是刻意的两层语义。
  // 读不到配置（还没登录 / 文件坏）按缺省档处理：`undefined` 就是聚焦视图。
  const [focusView, setFocusView] = useState(() =>
    isFocusViewMode(readUserPreferenceView().values.viewMode),
  );
  // 减少动效：只读一次（与上面的 `viewMode` 同一层），没有会话级覆盖。
  const [prefersReducedMotion] = useState(
    () => readUserPreferenceView().values.prefersReducedMotion === true,
  );
  const isExpandedRef = useRef(isExpanded);

  const [isTaskListVisible, setIsTaskListVisible] = useState(true);
  const [isBtwActive, setIsBtwActive] = useState(false);

  const [messages, setMessages] = useState<Message[]>([]);
  const [latestTotalTokens, setLatestTotalTokens] = useState(0);
  const [contextWindow, setContextWindow] = useState(200000);
  const [maxOutputTokens, setMaxOutputTokens] = useState(32000);

  // All message-state updates apply IMMEDIATELY via setMessages — no data-layer
  // throttling (removed 2026-10-15 after observing fully-immediate rendering in
  // a real terminal with no flicker: Ink's log-update only rewrites the dynamic
  // zone tail and its built-in maxFps:30 coalesces short-result line-count
  // oscillation). Arrival order = application order. See
  // docs/specs/core/stream-content-updates.md (2026-10-15 会议).

  useEffect(() => {
    isExpandedRef.current = isExpanded;
  }, [isExpanded]);

  const [isLoading, setIsLoading] = useState(false);
  const [sessionId, setSessionId] = useState("");
  const [isCommandRunning, setIsCommandRunning] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  const [compactionStream, setCompactionStream] = useState("");
  const [currentModel, setCurrentModelState] = useState("");
  const [configuredModels, setConfiguredModels] = useState<string[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);

  // MCP State
  const [mcpServerStatuses, setMcpServerStatuses] = useState<McpServerStatus[]>(
    [],
  );

  // Background tasks state
  const [backgroundTasks, setBackgroundTasks] = useState<BackgroundTask[]>([]);
  // Workflow runs state
  const [workflowRuns, setWorkflowRuns] = useState<WorkflowRun[]>([]);
  // Tasks state
  const [tasks, setTasks] = useState<Task[]>([]);

  // Command state
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>([]);

  // Agent definitions (for /agents overlay)
  const [agentDefinitions, setAgentDefinitions] = useState<
    SubagentConfiguration[]
  >([]);
  // Skill metadata (for /skills overlay)
  const [skills, setSkills] = useState<SkillMetadata[]>([]);
  // Hook configs per scope (for /hooks overlay)
  const [hooks, setHooks] = useState<
    Partial<
      Record<"user" | "project" | "plugin", Record<string, HookEventConfig[]>>
    >
  >({});

  // Permission state
  const [permissionMode, setPermissionModeState] = useState<PermissionMode>(
    initialPermissionMode ||
      (bypassPermissions ? "bypassPermissions" : "default"),
  );

  /**
   * 用户手动选过的权限档位 —— **只**给建会话的人读。
   *
   * 新对话的 agent 是异步建起来的（插件 / MCP / 配置都在里面），建好之前
   * `setPermissionMode` 没有 agent 可写，选择只落在上面的 state 里。以前建会话
   * 时不读它，会话就按启动 props 建起来，掉回配置里的 `permissions.defaultMode`
   * ——用户报到的是「新对话里切成跳过权限确认，第一条消息仍然按修改前询问」。
   *
   * 用独立标记而不是 state 的值：state 的初值永远非空（至少 `"default"`），拿它
   * 当覆盖值会把「用户没选过 → 跟随 `permissions.defaultMode`」变成「写死
   * default」。这里 `null` 才表示「没选过」。
   */
  const pendingPermissionModeRef = useRef<PermissionMode | null>(null);

  // Plan view state for the /plan command overlay
  const [planView, setPlanView] = useState<PlanViewData | null>(null);

  // /export: the rendered plain text stays in a ref — the dialog only needs the
  // stats and the default filename, and re-rendering the whole transcript on
  // every keystroke of the filename input would be pointless.
  const [exportDialog, setExportDialog] = useState<ExportDialogData | null>(
    null,
  );
  const exportContentRef = useRef("");

  // Confirmation state with queue-based architecture
  //
  // 「屏幕上哪一条」和「还排着什么」是同一个纯规则的两半，所以整组收进一个
  // `useReducer`（见文件头的 `confirmationQueueReducer`），入队与答完各只提交一次。
  const [
    { current: currentConfirmation, queue: confirmationQueue },
    dispatchConfirmation,
  ] = useReducer(confirmationQueueReducer, EMPTY_CONFIRMATION_QUEUE);
  // 有没有对话框 = 有没有 current：这两个以前永远同步写，不可能分叉，因此不再
  // 单独存一个布尔（外面对外的仍叫 `isConfirmationVisible`，名字不变）。
  const isConfirmationVisible = currentConfirmation !== null;
  // 选择器要的字段是 current 的逐字段映射 —— 它是视图、不是状态，算出来即可。
  // 字段名沿用入队前那个 state 的形状，消费侧（ChatInterface / ConfirmationSelector）
  // 一个字都不用改。
  const confirmingTool = useMemo(
    () =>
      currentConfirmation
        ? {
            name: currentConfirmation.toolName,
            input: currentConfirmation.toolInput,
            suggestedPrefix: currentConfirmation.suggestedPrefix,
            hidePersistentOption: currentConfirmation.hidePersistentOption,
            outsideSafeZoneDirectory:
              currentConfirmation.outsideSafeZoneDirectory,
            planContent: currentConfirmation.planContent,
            permissionMode: currentConfirmation.permissionMode,
            warning: currentConfirmation.warning,
          }
        : undefined,
    [currentConfirmation],
  );

  /**
   * The same approvals, keyed by id, so a phone can answer them.
   *
   * The queue above is the terminal's view of "what am I waiting on"; this map
   * is the phone's. Both resolve the same promise, so whichever side answers
   * first wins — that is the whole of the concurrency rule (spec: 前台 CLI
   * 故事场景 5), and it needs no arbitration beyond "delete on settle".
   */
  const remotePendingRef = useRef<
    Map<
      string,
      {
        context: ToolPermissionContext;
        settle: (decision: PermissionDecision) => void;
      }
    >
  >(new Map());
  const [remotePending, setRemotePending] = useState<
    Array<{ requestId: string; context: ToolPermissionContext }>
  >([]);
  const permissionCounterRef = useRef(0);

  const syncRemotePending = useCallback(() => {
    setRemotePending(
      [...remotePendingRef.current.entries()].map(([requestId, entry]) => ({
        requestId,
        context: entry.context,
      })),
    );
  }, []);

  // Remount state
  const [remountKey, setRemountKey] = useState(0);

  // Remount so Ink's append-only <Static> re-renders from scratch. Used on
  // structural actions (/clear, session switch, rewind, ctrl-o) where the
  // already-written Static output no longer matches the message list.
  //
  // The re-render duplicates whatever is still on screen, so the default erases
  // the screen *and* the terminal scrollback. `/clear` passes
  // `preserveScrollback`: it only wants a fresh conversation, and keeping the
  // old one scrollable above is the point of the command.
  const forceRemount = useCallback(
    (options?: { preserveScrollback?: boolean }) => {
      const remount = () => setRemountKey((prev) => prev + 1);
      if (options?.preserveScrollback && onClearOutput) {
        // ink's own clear erases just the frame it drew, leaving scrollback
        // intact — and resets the row bookkeeping a hand-written escape
        // sequence cannot reach.
        onClearOutput();
        remount();
        return;
      }
      stdout?.write("\u001b[2J\u001b[3J\u001b[0;0H", remount);
    },
    [onClearOutput, stdout],
  );

  // Status metadata state
  const [workingDirectory, setWorkingDirectory] = useState("");

  const agentRef = useRef<Agent | null>(null);

  /**
   * The notifier the remote path's content-carrying frames go out through (see
   * `remoteNotifications`). A ref because the agent callbacks are built in
   * `initializeAgent` below, before this component has the hook that owns the
   * connection.
   */
  const remoteNotifyRef = useRef<RemoteNotify | undefined>(undefined);

  // Full-list refresh — used only for structural changes (compact/clear/rewind/
  // collapse/init). Streaming updates flow through the incremental callbacks in
  // initializeAgent below.
  const refreshMessages = useCallback(() => {
    const agent = agentRef.current;
    if (!isExpandedRef.current && agent) {
      // `agent.messages` 是「最近一次压缩 + 其后消息」：CLI 屏幕只渲染最近几十
      // 条、清屏重放也只放这些条数，压缩前的历史在这里没有任何读者，留着只是把
      // 图片 base64 挂在堆上（spec ui/message-rendering-system.md「CLI 消息列表
      // 只加载压缩之后」）。从未压缩过的会话这里就是整条线程。
      const msgs = agent.messages.map(snapshotMessage);
      // The snapshot makes the SDK state authoritative: with no throttle
      // window there is nothing pending to cancel — every pre-pull update is
      // already applied and contained in `msgs`, and post-pull deltas append
      // on top of the snapshot. See docs/specs/core/stream-content-updates.md.
      setMessages(msgs);
      setLatestTotalTokens(extractLatestTotalTokens(msgs));
    }
  }, []);

  // Permission confirmation methods with queue support
  const showConfirmation = useCallback(
    async (
      toolName: string,
      toolInput?: Record<string, unknown>,
      suggestedPrefix?: string,
      hidePersistentOption?: boolean,
      planContent?: string,
      permissionMode?: PermissionMode,
      warning?: string,
      outsideSafeZoneDirectory?: string,
    ): Promise<PermissionDecision> => {
      const requestId = `cli_perm_${++permissionCounterRef.current}`;
      return new Promise<PermissionDecision>((resolve, reject) => {
        const context: ToolPermissionContext = {
          toolName,
          ...(toolInput ? { toolInput } : {}),
          ...(suggestedPrefix ? { suggestedPrefix } : {}),
          ...(hidePersistentOption !== undefined
            ? { hidePersistentOption }
            : {}),
          ...(outsideSafeZoneDirectory ? { outsideSafeZoneDirectory } : {}),
          ...(planContent ? { planContent } : {}),
          // Required on the context, and the phone renders it: which mode this
          // request is being judged under.
          permissionMode: permissionMode ?? "default",
          ...(warning ? { warning } : {}),
        };
        // Settling through the map is what keeps the phone's list honest: an
        // approval answered at the terminal must vanish from the phone too.
        const settle = (decision: PermissionDecision) => {
          remotePendingRef.current.delete(requestId);
          syncRemotePending();
          resolve(decision);
        };
        const cancel = () => {
          remotePendingRef.current.delete(requestId);
          syncRemotePending();
          reject();
        };
        remotePendingRef.current.set(requestId, { context, settle });
        syncRemotePending();
        const queueItem = {
          requestId,
          toolName,
          toolInput,
          suggestedPrefix,
          hidePersistentOption,
          outsideSafeZoneDirectory,
          planContent,
          permissionMode,
          warning,
          resolver: settle,
          reject: cancel,
        };

        // 入队即推进：没有在显示的确认时这一条直接成为「屏幕上那一条」。
        dispatchConfirmation({ type: "enqueue", item: queueItem });
      });
    },
    [syncRemotePending],
  );

  // Initialize AI manager
  const initializeAgent = useCallback(
    async (restoreSessionIdOverride?: string) => {
      const effectiveRestoreSessionId =
        restoreSessionIdOverride ?? restoreSessionId;

      // The remote path's copy of the payload-carrying frames (see
      // `remoteNotifications`: the streaming trio plus the error block), emitted
      // *beside* the local state updates — never instead of them, and outside the
      // `isExpanded` guards below, because the TUI's own view mode is not the
      // phone's. Built only while a sink exists, so a process with remote control
      // off allocates nothing per chunk.
      const remoteNotify = remoteNotifyRef.current;
      const remoteStream = remoteNotify
        ? remoteNotifications(remoteNotify)
        : undefined;

      const callbacks: AgentCallbacks = {
        // ── 插件 MODS：面板元信息、状态行、短暂提示（spec「终端形态」）──
        // 三者都只是**推送**：树永远由 `ModPane` 收到 `stale` 之后自己拉
        // （spec「架构约束」），所以这里连树字段都不需要读。
        onModPanelUpdate: (payload: ModPanelUpdatePayload) => {
          if (payload.closed) {
            setModPanes((prev) =>
              prev.filter(
                (pane) =>
                  pane.modId !== payload.modId ||
                  pane.paneId !== payload.paneId,
              ),
            );
            setModFocusPaneId((current) =>
              current === payload.paneId ? null : current,
            );
            return;
          }
          setModPanes((prev) => {
            const index = prev.findIndex(
              (pane) =>
                pane.modId === payload.modId && pane.paneId === payload.paneId,
            );
            if (index < 0) return [...prev, payload];
            const next = [...prev];
            next[index] = payload;
            return next;
          });
          // `$.ui.open({ focus: true })`：只有那一条推送带 `focus`，把键盘送进
          // 面板；之后每次重绘都不抢（否则用户打字打到一半会被换走焦点）。
          if (payload.focus) setModFocusPaneId(payload.paneId);
        },
        onModStatus: (payload: ModStatusPayload) => {
          setModStatuses((prev) => {
            const rest = prev.filter((line) => line.modId !== payload.modId);
            return payload.text === null ? rest : [...rest, payload];
          });
        },
        onModToast: (payload: ModToastPayload) => {
          setModToasts((prev) => [...prev, payload]);
          // 到点自己消失：与桌面端同一个 `timeoutMs`（宿主已夹进限额），mod 不
          // 需要再调一次来清。
          const timer = setTimeout(() => {
            setModToasts((prev) => prev.filter((toast) => toast !== payload));
          }, payload.timeoutMs);
          timer.unref?.();
        },
        // `$.ui.blit`：只换像素、不重画树（spec「画一张 cell 画布」）。画布是这
        // 一端画的，所以「有没有这块画布」「归谁」「尺寸对不对」也只有这里答得
        // 出 —— 判据与解析都在 `resolveModRasterBlit` 里（那边才拿得到台账）。
        onModBlit: (payload: ModRasterBlitRequest) => {
          const agent = agentRef.current;
          const outcome = resolveModRasterBlit(payload);
          if ("deny" in outcome) {
            agent?.resolveModBlit(payload.blitId, { deny: outcome.deny });
            return;
          }
          setModRasterFrames((prev) => ({
            ...prev,
            [rasterCanvasKey(payload.requestId, payload.key)]: outcome.frame,
          }));
          agent?.resolveModBlit(payload.blitId, {});
        },
        // ── Incremental message updates (no full-list pushes) ──────
        // Every update applies immediately via setMessages — no data-layer
        // throttling (removed 2026-10-15, see docs/specs/core/stream-content-updates.md).
        // Arrival order = application order; terminal write frequency is
        // bounded by Ink's built-in maxFps:30.
        onUserMessageAdded: () => {
          if (isExpandedRef.current || !agentRef.current) return;
          const msgs = agentRef.current.messages;
          const last = msgs[msgs.length - 1];
          if (!last || last.role !== "user") return;
          // Eager snapshot at callback time — React defers updater execution to
          // the batch flush, so evaluating snapshotMessage inside the updater
          // would read the SDK message after its in-place mutations.
          const snapshot = snapshotMessage(last);
          // One-shot structural update — applied directly (a window would
          // only delay the message card, no coalescing value).
          setMessages((prev) =>
            prev.some((m) => m.id === last.id) ? prev : [...prev, snapshot],
          );
        },
        onAssistantMessageAdded: (messageId: string) => {
          if (isExpandedRef.current || !agentRef.current) return;
          const msg = agentRef.current.messages.find((m) => m.id === messageId);
          if (!msg) return;
          // Eager snapshot (see onUserMessageAdded): `addAssistantMessage()`
          // fires this callback BEFORE the first delta writes into the shared
          // message, so capturing here copies the pre-mutation (empty) blocks.
          const snapshot = snapshotMessage(msg);
          setMessages((prev) =>
            prev.some((m) => m.id === messageId) ? prev : [...prev, snapshot],
          );
        },
        onAssistantMessageDiscarded: (messageId: string) => {
          // The streamed attempt died mid-body and was re-issued without
          // streaming; its half message is void (spec: 流式响应正文中途断连时
          // 降级为非流式重发).
          if (isExpandedRef.current) return;
          setMessages((prev) => prev.filter((m) => m.id !== messageId));
        },
        onAssistantContentUpdated: (params) => {
          remoteStream?.onAssistantContentUpdated(params);
          if (isExpandedRef.current) return;
          // Text delta: height grows monotonically → per-delta application.
          // No flush on end: this channel has no pending updates, and the
          // tool-running window must not be cut short by a text end.
          setMessages((prev) => applyContentDelta(prev, params));
        },
        onAssistantReasoningUpdated: (params) => {
          remoteStream?.onAssistantReasoningUpdated(params);
          if (isExpandedRef.current) return;
          setMessages((prev) => applyReasoningDelta(prev, params));
        },
        onToolBlockUpdated: (params) => {
          remoteStream?.onToolBlockUpdated(params);
          if (isExpandedRef.current) return;
          // All stages (start/streaming/running/end) apply directly —
          // `end` carries the authoritative final values.
          setMessages((prev) => applyToolBlockUpdate(prev, params));
        },
        onNoticeAdded: (notice) => {
          // The whole notice, `scope` included: the phone needs the
          // turn/event distinction as much as the desktop does. The local
          // block below stores level and content only.
          const { level, content } = notice;
          remoteStream?.onNoticeAdded(notice);
          if (isExpandedRef.current) return;
          // One-shot structural update — applied directly (a failure must not
          // be delayed by the tool-running window; a hook's round line must
          // not wait for the next `refreshMessages`).
          setMessages((prev) =>
            appendBlockToLastAssistant(prev, {
              type: "notice",
              level,
              content,
            }),
          );
        },
        onLatestTotalTokensChange: (tokens) => {
          setLatestTotalTokens(tokens);
        },
        onMcpServersChange: (servers) => {
          setMcpServerStatuses([...servers]);
        },
        onSessionIdChange: (sessionId) => {
          setSessionId(sessionId);
          // `/focus` 的覆盖只属于当时那条会话（spec ui/focus-view 场景 1、边界
          // 「恢复与跨端」）：会话身份一变就回到 `viewMode` 那一档。复位挂在这个
          // 唯一信号上——`/clear` 换新 id、`/resume` 载入另一条都经由此，
          // 不再依赖每个切会话的动作自己记得清。
          setFocusView(
            isFocusViewMode(readUserPreferenceView().values.viewMode),
          );
        },
        onCompactionStateChange: (isCompactingState) => {
          setIsCompacting(isCompactingState);
          if (!isCompactingState) {
            setCompactionStream("");
            // 压缩结束 = 上下文已经折叠成「摘要 + 保留轮次」：列表要跟着收缩，
            // 否则这一轮之后仍挂着压缩前的全量（自动压缩不走 `/compact` 那条
            // refresh 路径）。见 spec ui/message-rendering-system.md「CLI 消息
            // 列表只加载压缩之后」。
            refreshMessages();
          }
        },
        onCompactionContentUpdate: (content) => {
          // Delta of newly produced compaction text — appended; the loading
          // indicator renders only the last 30 characters (streaming tail).
          setCompactionStream((prev) => prev + content);
        },
        onBackgroundTasksChange: async (tasks) => {
          setBackgroundTasks([...tasks]);
          // Also refresh workflow runs since workflows are background tasks
          const runs = await agentRef.current?.getWorkflowRuns();
          if (runs) setWorkflowRuns([...runs]);
        },
        onTasksChange: (newTasks) => {
          setTasks((prev) => {
            if (
              prev.length === newTasks.length &&
              prev.every(
                (t, i) =>
                  t.id === newTasks[i].id && t.status === newTasks[i].status,
              )
            ) {
              return prev;
            }
            return [...newTasks];
          });
        },
        onPermissionModeChange: (mode) => {
          setPermissionModeState(mode);
        },
        onModelChange: (model) => {
          setCurrentModelState(model);
        },
        // CLI 的选择器只要名字，能力标识是 webview 输入卡片的事。
        onConfiguredModelsChange: (models) => {
          setConfiguredModels(models.map((m) => m.name));
        },
        onLoadingChange: (loading) => {
          setIsLoading(loading);
        },
        onCommandRunningChange: (running) => {
          setIsCommandRunning(running);
        },
        onQueuedMessagesChange: (messages) => {
          setQueuedMessages([...messages]);
        },
      };

      try {
        // Create the permission callback inside the try block to access showConfirmation
        const permissionCallback = async (
          context: ToolPermissionContext,
        ): Promise<PermissionDecision> => {
          try {
            return await showConfirmation(
              context.toolName,
              context.toolInput,
              context.suggestedPrefix,
              context.hidePersistentOption,
              context.planContent,
              context.permissionMode,
              context.warning,
              context.outsideSafeZoneDirectory,
            );
          } catch {
            // If confirmation was cancelled or failed, deny the operation
            return {
              behavior: "deny",
              message: OPERATION_CANCELLED_BY_USER,
            };
          }
        };

        const agent = await Agent.create({
          callbacks,
          restoreSessionId: effectiveRestoreSessionId,
          continueLastSession,
          logger,
          permissionMode:
            initialPermissionMode ||
            (bypassPermissions ? "bypassPermissions" : undefined),
          canUseTool: permissionCallback,
          stream: true,
          plugins: pluginDirs?.map((path) => ({ type: "local", path })),
          skillsSources,
          tools,
          allowedTools,
          disallowedTools,
          workdir,
          worktreeName: worktreeSession?.name,
          isNewWorktree: worktreeSession?.isNew,
          model,
          mcpServers,
          // This session was created from the interactive CLI → `app.entrypoint`.
          entrypoint: "cli",
          // The TUI draws mod panels and bands above the composer (spec
          // `ecosystem/plugin-mods.md`「终端形态」). Declared rather than derived:
          // `wave -p` reports the same entrypoint and draws nothing.
          renderSurfaces: ["terminal"],
        });

        agentRef.current = agent;

        // `Agent.create` 是异步的（配置 / 插件 / MCP 都在里面），这期间输入框已经
        // 能用：此刻选的档位在 `setPermissionMode` 时没有 agent 可写，只能记在
        // `pendingPermissionModeRef` 里（见那里的注释）。会话刚建好，在这里补上，
        // 否则新会话的第一条消息仍按配置默认档执行。
        const pendingMode = pendingPermissionModeRef.current;
        if (pendingMode) {
          await agent.setPermissionMode(pendingMode);
        }

        // Inject worktree session into this agent's own DI container so system
        // prompts and permission checks reflect the CLI -w worktree. This state is
        // per-session, not process-global (see docs/specs/multi-agent/worktree.md FR-042).
        if (worktreeSession) {
          const session: WorktreeSession = {
            originalCwd: originalCwd ?? worktreeSession.repoRoot,
            worktreePath: worktreeSession.path,
            worktreeBranch: worktreeSession.branch,
            worktreeName: worktreeSession.name,
            isNew: worktreeSession.isNew,
            repoRoot: worktreeSession.repoRoot,
          };
          agent.setWorktreeSession(session);
        }

        // Get initial state — all synchronous reads, so a notification arriving
        // mid-init cannot be overwritten by a stale read. The list is
        // `agent.messages` (the API context): after compaction that is the
        // summary plus the rounds the compaction kept, which is exactly what
        // the CLI shows (spec ui/message-rendering-system.md「CLI 消息列表只加载
        // 压缩之后」); a never-compacted session is the whole thread.
        setSessionId(agent.sessionId);
        setMessages(agent.messages.map(snapshotMessage));
        setLatestTotalTokens(extractLatestTotalTokens(agent.messages));
        setIsLoading(agent.isLoading);
        setIsCommandRunning(agent.isCommandRunning);
        setIsCompacting(agent.isCompacting);
        setPermissionModeState(agent.getPermissionMode());
        setWorkingDirectory(agent.currentWorkdir);
        setCurrentModelState(agent.getModelConfig().model || "");
        setConfiguredModels(agent.getConfiguredModels().map((m) => m.name));
        setContextWindow(agent.getContextWindow());
        setMaxOutputTokens(agent.getMaxOutputTokens?.() ?? 32_000);

        // Get initial MCP servers state
        const initialMcpServers = agent.getMcpServers?.() || [];
        setMcpServerStatuses(initialMcpServers);

        // Get initial commands (`command.describe` runs on every draw, so the
        // list arrives asynchronously).
        const agentSlashCommands = (await agent.getSlashCommands?.()) || [];
        setSlashCommands(agentSlashCommands);

        // Get initial agent definitions
        const initialAgentDefinitions =
          agent.getSubagentConfigurations?.() || [];
        setAgentDefinitions(initialAgentDefinitions);

        // Get initial skill metadata
        const initialSkills = agent.getSkillMetadata?.() || [];
        setSkills(initialSkills);

        // Get initial hooks (user/project from settings.json, plugin from
        // the hook manager's plugin-registered set) — snapshot for /hooks.
        const [userHooks, projectHooks, pluginHooks] = await Promise.all([
          agent.getHooksByScope("user"),
          agent.getHooksByScope("project"),
          agent.getHooksByScope("plugin"),
        ]);
        setHooks({
          user: userHooks,
          project: projectHooks,
          plugin: pluginHooks,
        });
      } catch (error) {
        console.error("Failed to initialize AI manager:", error);
      }
    },
    [
      restoreSessionId,
      continueLastSession,
      bypassPermissions,
      showConfirmation,
      pluginDirs,
      skillsSources,
      tools,
      allowedTools,
      disallowedTools,
      workdir,
      worktreeSession,
      originalCwd,
      model,
      initialPermissionMode,
      mcpServers,
      refreshMessages,
    ],
  );

  // 一次性提示（Notifications 行那一格灰字）：多来源共用同一个槽位，谁最后设置谁
  // 显示，数秒后自行消失。既有来源是插件变更 / 重载完成（docs/specs/ecosystem/
  // plugin.md「插件变更提示」），2026-11-16 起加上进程级的一类提示
  // （docs/specs/enterprise/server-managed-config.md「私有化未授权时给出一次性提示」）。
  const [hint, setHint] = useState<string | null>(null);
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 插件 MODS 的终端 surface 状态（spec `ecosystem/plugin-mods.md`「终端形态」）：
  // 面板只存元信息，树由 `ModPane` 每帧自己拉；状态行与提示是两条独立的推送。
  const [modPanes, setModPanes] = useState<ModPanelUpdatePayload[]>([]);
  const [modFocusPaneId, setModFocusPaneId] = useState<string | null>(null);
  const [modStatuses, setModStatuses] = useState<ModStatusPayload[]>([]);
  const [modToasts, setModToasts] = useState<ModToastPayload[]>([]);
  // `$.ui.blit` 换上去的像素：按「站点实例 + 元素 key」存最新一帧，`Raster` 从
  // 这里取，不重跑 `ui.render`（spec「画一张 cell 画布」）。
  const [modRasterFrames, setModRasterFrames] = useState<
    Record<string, ModRasterFrame>
  >({});

  const showHint = useCallback((message: string) => {
    setHint(message);
    if (hintTimer.current) {
      clearTimeout(hintTimer.current);
    }
    // 一次性提示：数秒后自行消失，不留常驻标识。
    hintTimer.current = setTimeout(() => setHint(null), 8000);
  }, []);

  /**
   * `/focus [on|off]`（spec ui/focus-view.md 场景 1）：切换**当前会话**的聚焦
   * 视图，不落盘。裸 `/focus` 取反；`/focus on` / `/focus off` 显式设定；别的参数
   * 不猜，回一句用法。
   *
   * 切换要整屏重印（与 Ctrl+O 同一条路）：Ink 的 `<Static>` 游标记的是「这一份
   * 列表已经打印了几项」，而全量与折叠两份列表长度不同，把游标套到另一份上只会
   * 重印（关掉聚焦视图时把整段历史再打一遍）或漏印（刚打开时新的折叠行要等游标
   * 追上来才出现）。已打印的行改不了，只能清屏重来。
   */
  const toggleFocusView = useCallback(
    (args?: string) => {
      const arg = args?.trim().toLowerCase();
      if (arg !== undefined && arg !== "" && arg !== "on" && arg !== "off") {
        showHint("用法：/focus [on|off]");
        return;
      }
      const next = arg === "on" ? true : arg === "off" ? false : !focusView;
      if (next !== focusView) {
        setFocusView(next);
        // Redundant `/focus on` (already on) must not wipe the screen.
        forceRemount();
      }
      showHint(next ? "聚焦视图：开" : "聚焦视图：关");
    },
    [focusView, forceRemount, showHint],
  );

  // ── 插件 MODS 的 surface 接口（spec「终端形态」）──
  // 三个都直接打在 agent 实例上：终端是**进程内** surface，没有 stdio 那一层。
  const renderModPanel = useCallback(
    async (
      modId: string,
      paneId: string,
      layout?: ModPaneLayout,
    ): Promise<ModPanelRenderResult> => {
      const agent = agentRef.current;
      if (!agent) {
        return {
          modId,
          paneId,
          revision: 0,
          tree: null,
          error: "会话还没就绪",
        };
      }
      // 摆法与版面事实由 `ModPane` 报上来（spec「`ui.render` 的 `e.props`」）：
      // 终端永远落在输入框上方（`placement: "inline"`），行数是这一帧面板正文
      // 真能用的行数 —— 自己分页的 mod 靠它决定窗口大小，缺省值会让它剪错。
      return agent.renderModPanel(modId, paneId, layout ?? {});
    },
    [],
  );

  const renderModBand = useCallback(async (): Promise<
    ModBandRenderResult[]
  > => {
    const agent = agentRef.current;
    if (!agent) return [];
    return agent.renderModBand();
  }, []);

  // 输入框那行提示（spec「`PromptHint`：输入框那行提示」）：三个入参里只有
  // 「有没有草稿」「是不是正在跑」需要从这一端报上去，节流（300ms）由 InputBox
  // 做 —— 它才是敲键那一路的拥有者。
  const renderModPromptHint = useCallback(
    async (props: {
      isDraft: boolean;
      isWorking: boolean;
    }): Promise<string> => {
      const agent = agentRef.current;
      if (!agent) return "";
      return agent.renderModPromptHint(props);
    },
    [],
  );

  const sendModPanelEvent = useCallback(
    async (
      modId: string,
      paneId: string,
      kind: "press" | "input" | "select" | "focus" | "close" | "scroll",
      key: string,
      value?: string,
      scroll?: ModPanelScrollRequest,
    ): Promise<Partial<import("wave-agent-sdk").ModPanelEventResult>> => {
      const agent = agentRef.current;
      const sessionId = agent?.sessionId;
      if (!agent || !sessionId) return {};
      return agent.handleModPanelEvent({
        sessionId,
        modId,
        paneId,
        key,
        kind,
        ...(value === undefined ? {} : { value }),
        ...(scroll === undefined ? {} : { scroll }),
        ...(kind === "close" ? { origin: "person" as const } : {}),
      });
    },
    [],
  );

  // 这一端摊开的是哪个面板、键盘在哪个（spec「面板的显示与焦点」）：全量快照、
  // 只存一组，`$.ui.panes()` 的 `isShown` / `isFocused` 就从这儿来。终端是
  // **进程内** surface，直接打在 agent 上，没有 stdio 那一层。
  const reportModPaneView = useCallback(
    (
      shown: import("wave-agent-sdk").ModPaneRef | null,
      focused: import("wave-agent-sdk").ModPaneRef | null,
    ) => {
      agentRef.current?.setModPaneView({ shown, focused });
    },
    [],
  );

  const notifyPluginChange = useCallback(() => {
    showHint(PLUGIN_CHANGE_PENDING_MESSAGE);
  }, [showHint]);

  // 进程级提示（私有化未授权 / 登录过期 / 配置文件解析失败）都是**进程级**事件：
  // 拉托管配置被授权闸门拦下、SSO 会话过期、settings 文件解析失败，都早于或独立
  // 于任何会话，由 SDK 去重后回调。文案是 SDK 给的原文，这里不加工、不拼第二句
  // （spec「私有化未授权时给出一次性提示」场景 1）。
  useEffect(
    () => onHostNotice((notice) => showHint(notice.message)),
    [showHint],
  );

  const reloadPlugins = useCallback(async () => {
    const agent = agentRef.current;
    if (!agent) return;
    try {
      const result = await agent.reloadPlugins();
      // 换装后本进程各会话的能力已变，UI 侧的命令 / 子代理 / 技能列表同步重读。
      setSlashCommands((await agent.getSlashCommands?.()) || []);
      setAgentDefinitions(agent.getSubagentConfigurations?.() || []);
      setSkills(agent.getSkillMetadata?.() || []);
      if (result.failures.length > 0) {
        // 失败不回滚：如实提示，会话继续可用（spec 场景 11）。
        showHint(
          `${PLUGIN_RELOADED_MESSAGE}部分插件加载失败：${result.failures
            .map((failure) => `${failure.path}: ${failure.error}`)
            .join("；")}`,
        );
      } else {
        showHint(PLUGIN_RELOADED_MESSAGE);
      }
    } catch (error) {
      showHint(
        `插件重载失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }, [showHint]);

  // Run initial agent creation
  useEffect(() => {
    void initializeAgent();
  }, [initializeAgent]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (agentRef.current) {
        const agent = agentRef.current;
        try {
          // Display usage summary before cleanup
          const usages = agent.usages;
          const sessionFilePath = agent.sessionFilePath;
          displayUsageSummary(usages, sessionFilePath);
        } catch {
          // Silently ignore usage summary errors during cleanup
        }

        // Park the promise instead of dropping it: the exit path in `cli.tsx`
        // awaits it before `process.exit()` so the teardown actually runs
        // (see `pendingAgentDestroy`). Failures are swallowed so a broken
        // teardown cannot turn a clean exit into an unhandled rejection.
        pendingAgentDestroy = agent.destroy().catch((error: unknown) => {
          logger.warn("Agent teardown failed during exit:", error);
        });
      }
    };
  }, []);

  // Send message function (including judgment logic)
  const sendMessage = useCallback(
    async (
      content: string,
      images?: Array<{ path: string; mimeType: string }>,
      longTextMap?: Record<string, string>,
    ) => {
      // Check if there's content to send (text content or image attachments)
      const hasTextContent = content.trim();
      const hasImageAttachments = images && images.length > 0;

      if (!hasTextContent && !hasImageAttachments) return;

      try {
        const expandedContent = longTextMap
          ? expandLongTextPlaceholders(content, longTextMap)
          : content;

        // Handle bash mode - check if it's a bash command (starts with ! and only one line)
        if (
          expandedContent.startsWith("!") &&
          !expandedContent.includes("\n") &&
          !hasImageAttachments
        ) {
          const command = expandedContent.substring(1).trim();
          if (command) {
            await agentRef.current?.bang(command);
            return;
          }
        }

        try {
          await agentRef.current?.sendMessage(expandedContent, images);
        } catch (error) {
          console.error("Failed to send message:", error);
        }
      } catch (error) {
        console.error("Failed to send message:", error);
      }
    },
    [],
  );

  const askBtw = useCallback(
    async (
      question: string,
      abortSignal?: AbortSignal,
      onContent?: (content: string) => void,
    ) => {
      if (!agentRef.current) {
        throw new Error("Agent not initialized");
      }
      return await agentRef.current.askBtw(question, abortSignal, onContent);
    },
    [],
  );

  const clearMessages = useCallback(async () => {
    await agentRef.current?.clearMessages();
    refreshMessages();
    forceRemount({ preserveScrollback: true });
  }, [refreshMessages, forceRemount]);

  const compact = useCallback(
    async (instructions?: string) => {
      await agentRef.current?.compact(instructions);
      refreshMessages();
      forceRemount();
    },
    [refreshMessages, forceRemount],
  );

  // /rename: set the current conversation's custom title. The title is stored
  // as a reserved `custom-title` entry appended to the session's own JSONL
  // file, so `wave -r` and every GUI host read the same value. A blank title
  // only prints the usage hint — no AI-generated titles (spec:
  // session-management.md "不做 AI 自动标题").
  const renameSession = useCallback(async (args?: string) => {
    const agent = agentRef.current;
    if (!agent) return;

    const title = (args ?? "").trim();
    const showResult = (content: string) => {
      setMessages((prev) => [
        ...prev,
        {
          id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
          role: "assistant",
          timestamp: new Date().toISOString(),
          blocks: [{ type: "text", content, stage: "end" }],
        },
      ]);
    };

    if (!title) {
      showResult("Usage: /rename <title>");
      return;
    }

    try {
      await agent.renameSession(title);
      showResult(`Conversation renamed to "${title}".`);
    } catch (error) {
      showResult(
        `Failed to rename conversation: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }, []);

  // /branch: copy this conversation into a new session and switch to it (spec
  // commands/branch-command.md). The copy is an ordinary session file, so the
  // switch below is the same one /resume does — only the notice differs.
  const branchSession = useCallback(
    async (args?: string) => {
      const agent = agentRef.current;
      if (!agent) return;

      const showResult = (content: string) => {
        setMessages((prev) => [
          ...prev,
          {
            id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
            role: "assistant",
            timestamp: new Date().toISOString(),
            blocks: [{ type: "text", content, stage: "end" }],
          },
        ]);
      };

      // Ignored mid-turn, same as /clear and /rewind: it must not swap the
      // session out from under a running reply.
      if (agent.isLoading) {
        return;
      }

      const originalSessionId = agent.sessionId;
      try {
        const branched = await agent.branchSession(args);
        if (!branched) {
          // Only the empty-conversation case reaches here (a running turn is
          // filtered above), so this is the whole answer.
          showResult("Nothing to branch yet.");
          return;
        }

        setSessionId(agent.sessionId);
        setWorkingDirectory(agent.currentWorkdir);
        setIsLoading(agent.isLoading);
        refreshMessages();
        forceRemount();
        showResult(
          `Branched session "${branched.title}". You're now in the new one (${branched.sessionId}). Back to the original: /resume ${originalSessionId}`,
        );
      } catch (error) {
        showResult(
          `Failed to branch conversation: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
    [forceRemount, refreshMessages],
  );

  // 「从这条消息 Fork」的引擎一侧（spec `ui/message-actions.md` 故事 3）：远控页
  // 把切点发过来，复制与切换都走 `agent.branchSession` —— 与 `/branch` 同一段
  // 逻辑，区别只在切点（这里由页面给），以及不往屏幕上补那句终端 notice：页面
  // 的列表会随 sessionId 变化整份重拉（`messagesChange` 信号 + getMessages）。
  const forkSession = useCallback(
    async (
      upToMessageId?: string,
    ): Promise<{ sessionId: string; title: string } | null> => {
      const agent = agentRef.current;
      if (!agent) return null;
      // 前台 CLI 的远控页只有一条会话槽位（页面看的就是终端里这一条），所以正在
      // 跑一轮时先中断再切（spec ui/message-actions.md 故事 3 场景 8）。
      const branched = await agent.branchSession(undefined, {
        upToMessageId,
        mode: "interrupt",
      });
      if (!branched) return null;
      setSessionId(agent.sessionId);
      setWorkingDirectory(agent.currentWorkdir);
      setIsLoading(agent.isLoading);
      refreshMessages();
      forceRemount();
      return branched;
    },
    [forceRemount, refreshMessages],
  );

  // /context: append a read-only report of what is occupying the context
  // window (spec: commands/context-command.md). It is a UI-only assistant text
  // message — same display path as /context's notice — so it never enters the
  // model's context and never blocks the next turn.
  const showContextBreakdown = useCallback(async () => {
    const agent = agentRef.current;
    if (!agent) return;

    const sessionAtRequest = agent.sessionId;
    const showResult = (content: string) => {
      setMessages((prev) => [
        ...prev,
        {
          id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
          role: "assistant",
          timestamp: new Date().toISOString(),
          blocks: [{ type: "text", content, stage: "end" }],
        },
      ]);
    };

    try {
      const breakdown = await agent.getContextBreakdown();
      // The report was built from the session that was active when the command
      // ran; if it moved on (/resume, /clear) the numbers belong to another
      // conversation, so drop them instead of pasting them onto the new one.
      if (agent.sessionId !== sessionAtRequest) return;
      showResult(formatContextBreakdown(breakdown));
    } catch (error) {
      showResult(
        `Failed to read context usage: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }, []);

  // /export: render the conversation's transcript to plain text and hand it to
  // the clipboard or a `.txt` file (spec: commands/export-command.md; the shape
  // mirrors Claude Code's `/export`). The text is read from the session's own
  // transcript, not from `agent.messages` — the latter starts after the last
  // compaction (`refreshMessages`), and an export that silently drops everything
  // before the compression point would be a lie. Every outcome lands in the
  // conversation as a UI-only message, same display path as /rename.
  const showExportResult = useCallback((content: string) => {
    setMessages((prev) => [
      ...prev,
      {
        id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
        role: "assistant",
        timestamp: new Date().toISOString(),
        blocks: [{ type: "text", content, stage: "end" }],
      },
    ]);
  }, []);

  const saveExportToFile = useCallback(
    async (filename: string) => {
      setExportDialog(null);
      // "The current directory" is the session's live workdir (the one Bash
      // spawns in), not `process.cwd()` — after a `cd` they differ.
      const target = join(
        agentRef.current?.currentWorkdir ?? process.cwd(),
        ensureTxtExtension(filename),
      );
      try {
        await writeFile(target, exportContentRef.current, "utf8");
        showExportResult(`Conversation exported to: ${target}`);
      } catch (error) {
        showExportResult(
          `Failed to export conversation: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
    [showExportResult],
  );

  const copyExportToClipboard = useCallback(async () => {
    setExportDialog(null);
    const copied = await setClipboardText(exportContentRef.current);
    if (copied) {
      showExportResult("Conversation copied to clipboard");
      return;
    }
    // `setClipboardText` writes an OSC 52 sequence and reports whether it could
    // write at all; it cannot know whether the terminal honoured it. Its
    // contract (utils/clipboard.ts) is that a caller with another place to put
    // the text points there instead of failing silently.
    showExportResult(
      "Failed to copy conversation to clipboard: this terminal did not accept the clipboard sequence. Use /export <filename> to save it to a file instead.",
    );
  }, [showExportResult]);

  // Esc on the option list cancels the export and says so, like Claude Code.
  const closeExportDialog = useCallback(() => {
    setExportDialog(null);
    showExportResult("Export cancelled");
  }, [showExportResult]);

  const exportTranscript = useCallback(
    async (args?: string) => {
      const agent = agentRef.current;
      if (!agent) return;

      let exported;
      try {
        exported = await agent.exportTranscript();
      } catch (error) {
        if (error instanceof TranscriptUnavailableError) {
          // Two reasons, two different answers: a cleaned-up transcript is a
          // normal end state (`cleanupPeriodDays`, default 30 days), a read
          // failure is a bug the user cannot fix by waiting. The wording lives
          // in the SDK because the desktop's `/export` says the same thing.
          showExportResult(describeTranscriptUnavailable(error));
          return;
        }
        showExportResult(
          `Failed to export conversation: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return;
      }

      if (exported.messages.length === 0) {
        showExportResult(
          "Nothing to export yet: this conversation has no messages.",
        );
        return;
      }

      exportContentRef.current = await renderTranscriptPlainText(
        exported.messages,
      );

      // `/export <filename>` writes straight to that file, skipping the picker
      // (Claude Code's `/export <filename>` branch).
      const filename = (args ?? "").trim();
      if (filename) {
        await saveExportToFile(filename);
        return;
      }

      setExportDialog({
        defaultFilename: buildExportFilename(exported.messages, new Date()),
        stats: exported.stats,
      });
    },
    [showExportResult, saveExportToFile],
  );

  // /resume: switch to another conversation without leaving the process. The
  // session id and its on-disk project directory move together, so the next
  // message is appended to the target's own transcript. A failed restore leaves
  // the current session untouched and only surfaces a notice.
  const resumeSession = useCallback(
    async (sessionId: string, resumeWorkdir?: string) => {
      const agent = agentRef.current;
      if (!agent) return;

      try {
        await agent.restoreSession(
          sessionId,
          resumeWorkdir ? { workdir: resumeWorkdir } : undefined,
        );
      } catch (error) {
        // UI-only notice (same display path as /context's report): nothing was
        // switched, so nothing about the failed target is persisted.
        setMessages((prev) => [
          ...prev,
          {
            id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
            role: "assistant",
            timestamp: new Date().toISOString(),
            blocks: [
              {
                type: "notice",
                level: "error",
                content: `Failed to resume conversation: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              },
            ],
          },
        ]);
        return;
      }

      setSessionId(agent.sessionId);
      setWorkingDirectory(agent.currentWorkdir);
      setIsLoading(agent.isLoading);
      // `/focus` 的覆盖随 sessionId 在 `onSessionIdChange` 里一起回到持久默认，
      // 这里不再单独复位（spec ui/focus-view 边界「恢复与跨端」）。
      refreshMessages();
      forceRemount();
    },
    [forceRemount, refreshMessages],
  );

  // Unified interrupt method, interrupt both AI messages and command execution
  const abortMessage = useCallback(() => {
    agentRef.current?.abortMessage();
  }, []);

  const recallQueuedMessage = useCallback((): QueuedMessage | null => {
    return agentRef.current?.recallQueuedMessage() ?? null;
  }, []);

  const removeQueuedMessageById = useCallback((id: string): boolean => {
    return agentRef.current?.removeQueuedMessageById(id) ?? false;
  }, []);

  // Permission management methods
  const setPermissionMode = useCallback((mode: PermissionMode) => {
    // 记下来：会话还没建起来时（新对话的 agent 还在异步初始化），这次选择只能
    // 交给 `initializeAgent` 在建会话时带上（见 `pendingPermissionModeRef`）。
    pendingPermissionModeRef.current = mode;
    setPermissionModeState((prev) => {
      if (prev === mode) return prev;
      if (agentRef.current && agentRef.current.getPermissionMode() !== mode) {
        agentRef.current.setPermissionMode(mode);
      }
      return mode;
    });
  }, []);

  // /plan command handler:
  // - Outside plan mode: switch to plan mode, wait for the plan file path
  //   (generated asynchronously by PlanManager), then either send the given
  //   description as a message (starting a plan query) or show a confirmation.
  // - Inside plan mode: display the current plan file contents; `/plan open`
  //   is not supported on any end (spec: plan-mode.md "三端均不支持").
  const handlePlanCommand = useCallback(
    async (args?: string) => {
      const agent = agentRef.current;
      const description = args?.trim() ?? "";
      const argList = description.split(/\s+/).filter(Boolean);
      const wantsOpen = argList[0] === "open";

      if (permissionMode !== "plan") {
        setPermissionMode("plan");
        // Wait for the plan file path to be generated before triggering a
        // query so the model always receives the plan file location (spec:
        // plan-mode.md "路径生成必须先于查询触发").
        const planPath = await agent?.awaitPlanFilePath();

        if (description && !wantsOpen) {
          await sendMessage(description);
          return;
        }
        setPlanView({ message: "Enabled plan mode", path: planPath });
        return;
      }

      // Already in plan mode — display the current plan file contents.
      const planPath =
        agent?.getPlanFilePath() ?? (await agent?.awaitPlanFilePath());
      if (!planPath) {
        setPlanView({ message: "No plan written yet." });
        return;
      }
      try {
        const content = await readFile(planPath, "utf8");
        setPlanView({ path: planPath, content });
      } catch (error) {
        logger.warn("Failed to read plan file:", error);
        setPlanView({ message: "No plan written yet." });
      }
    },
    [permissionMode, sendMessage, setPermissionMode],
  );

  // MCP management methods - delegate to Agent
  const connectMcpServer = useCallback(async (serverName: string) => {
    return (await agentRef.current?.connectMcpServer(serverName)) ?? false;
  }, []);

  const disconnectMcpServer = useCallback(async (serverName: string) => {
    return (await agentRef.current?.disconnectMcpServer(serverName)) ?? false;
  }, []);

  const reconnectMcpServer = useCallback(async (serverName: string) => {
    return (await agentRef.current?.reconnectMcpServer(serverName)) ?? false;
  }, []);

  const setMcpServerEnabled = useCallback(
    async (serverName: string, enabled: boolean) => {
      return (
        (await agentRef.current?.setMcpServerEnabled(serverName, enabled)) ?? {
          ok: false,
          error: "会话还没有准备好",
        }
      );
    },
    [],
  );

  // Authorization actions the MCP panel drives in place (spec ecosystem/mcp.md
  // 场景 28). All three are plain Agent calls: the panel owns the interaction,
  // the SDK owns the flow and the credential file, so there is no second
  // implementation of OAuth in the CLI.
  const reauthorizeMcpServer = useCallback(async (serverName: string) => {
    return (await agentRef.current?.reauthorizeMcpServer(serverName)) ?? false;
  }, []);

  const completeMcpAuthorization = useCallback(
    async (serverName: string, value: string) => {
      const result = await agentRef.current?.completeMcpAuthorization(
        serverName,
        value,
      );
      return result?.ok ?? false;
    },
    [],
  );

  const clearMcpAuthorization = useCallback(async (serverName: string) => {
    return (
      (await agentRef.current?.clearMcpAuthorization(serverName)) ?? {
        ok: false,
        revoked: false,
        kept: 0,
        error: "会话还没有准备好",
      }
    );
  }, []);

  // Background task management methods - delegate to Agent
  const getBackgroundTaskOutput = useCallback((taskId: string) => {
    if (!agentRef.current) return null;
    return agentRef.current.getBackgroundTaskOutput(taskId);
  }, []);

  const stopBackgroundTask = useCallback((taskId: string) => {
    if (!agentRef.current) return false;
    return agentRef.current.stopBackgroundTask(taskId);
  }, []);

  // 单个 agent 的活动日志尾部（spec multi-agent/workflow.md「查看单个 agent 的
  // 执行详情」）：CLI 内嵌 Agent，所以直接读，不经过命令通道。读不到就是空串。
  const getWorkflowAgentActivity = useCallback(
    (runId: string, agentIndex: number) => {
      if (!agentRef.current) return "";
      return agentRef.current.getWorkflowAgentActivity(runId, agentIndex)
        .activity;
    },
    [],
  );

  const saveWorkflowScript = useCallback(
    async (
      runId: string,
      options: { name: string; scope: "project" | "user"; overwrite?: boolean },
    ) => {
      if (!agentRef.current) {
        throw new Error("Agent not available");
      }
      return agentRef.current.saveWorkflowScript(runId, options);
    },
    [],
  );

  const hasSlashCommand = useCallback((commandId: string) => {
    if (!agentRef.current) return false;
    return agentRef.current.hasSlashCommand(commandId);
  }, []);

  // 关掉当前这条；队列里还有就直接顶上下一条（reducer 里一次提交完成，不再像
  // 以前那样先置空、等一个 effect 再开下一条）。
  const hideConfirmation = useCallback(() => {
    dispatchConfirmation({ type: "settle" });
  }, []);

  const handleConfirmationDecision = useCallback(
    (decision: PermissionDecision) => {
      if (currentConfirmation) {
        currentConfirmation.resolver(decision);
      }
      hideConfirmation();
    },
    [currentConfirmation, hideConfirmation],
  );

  const handleConfirmationCancel = useCallback(() => {
    if (currentConfirmation) {
      currentConfirmation.reject();
    }
    agentRef.current?.abortMessage();
    hideConfirmation();
  }, [currentConfirmation, hideConfirmation]);

  // Mirrors for the remote-control host: it outlives any single render, so it
  // must read the confirmation showing *now* rather than the one captured when
  // it was built.
  const currentConfirmationRef = useRef<typeof currentConfirmation>(null);
  useEffect(() => {
    currentConfirmationRef.current = currentConfirmation;
  }, [currentConfirmation]);
  const hideConfirmationRef = useRef(hideConfirmation);
  useEffect(() => {
    hideConfirmationRef.current = hideConfirmation;
  }, [hideConfirmation]);

  /**
   * Answer an approval from the phone. It settles the same promise the terminal
   * is waiting on, so this advances the session exactly as pressing the key
   * would — and if that request is the one on screen, the dialog goes away.
   */
  const respondPermission = useCallback(
    (requestId: string, decision: PermissionDecision) => {
      const entry = remotePendingRef.current.get(requestId);
      if (!entry) return;
      entry.settle(decision);
      if (currentConfirmationRef.current?.requestId === requestId) {
        hideConfirmationRef.current();
      }
    },
    [],
  );

  const getAvailableTools = useCallback(
    () => agentRef.current?.getAvailableToolNames() ?? [],
    [],
  );

  // Serve this foreground session to a phone, if the switch allows it. The hook
  // owns the outbound connection; it reads current state through a ref, so
  // passing the values here (rather than wiring callbacks into every setter) is
  // what keeps this the whole of the integration.
  const remoteControl = useRemoteControl({
    workdir: workdir ?? process.cwd(),
    // 会话身份取 agent 的会话起点（不随 bash `cd` 漂移），不是上面那个会动的 workdir。
    sessionCwd: () =>
      agentRef.current?.sessionWorkdir ?? workdir ?? process.cwd(),
    sessionId,
    messages,
    isLoading,
    permissionMode,
    latestTotalTokens,
    contextWindow,
    maxOutputTokens,
    // 手机侧会话列表的标题材料：`customTitle` 不走 React state（agent 自己存着，
    // 重命名后即刻生效），所以按「取当前值」的函数递给门面。
    customTitle: () => agentRef.current?.customTitle,
    hasRunningBackgroundWork: backgroundTasks.length > 0,
    hasPendingMessages: queuedMessages.length > 0,
    // 场景 26 的会话状态族：远控页按状态重读 `getSessionInfo`，这四个是它的
    // 当前值（回调本就把它们写进 state，这里原样递给门面即可）。
    tasks,
    backgroundTasks,
    isCompacting,
    isCommandRunning,
    queuedMessages,
    pending: remotePending,
    availableTools: getAvailableTools,
    sendMessage: (text) => sendMessage(text),
    abort: () => {
      // 中断 = 这一轮作废，挂在它身上的待审批一起作废（spec ui/confirm-ui.md
      // 边界「中断本轮之后那张卡会残留吗」）：手机那页的卡陈列的就是这份表，
      // 不在这里收掉，本轮结束之后它仍挂在手机上 —— 点它只会答一条已经没人
      // 等的请求。按「用户中止」结算，与终端里按 Esc 落到同一条答复。
      for (const entry of [...remotePendingRef.current.values()]) {
        entry.settle({
          behavior: "deny",
          message: OPERATION_CANCELLED_BY_USER,
        });
      }
      agentRef.current?.abortMessage();
    },
    setPermissionMode,
    respondPermission,
    // 远控页挂上来的事实只影响「本轮给模型声明哪些工具」（spec
    // core/session-consumers.md），agent 自己把附加消费者与入口推导的基础集
    // 合成，这里只转发。
    setPageAttached: (attached) =>
      agentRef.current?.setAttachedConsumers(attached ? ["remote-page"] : []),
    // 会话自身的维护动作（重命名 / 压缩 / 指令清单）：页面能直接用，且都由这一份
    // 会话状态来答，所以给的是「取当前值」的函数。重命名走 agent 而非 /rename 命令，
    // 是为了让失败以 RPC 错误回给页面（TUI 那条路径把错误渲染成一条消息）。
    renameSession: (title) => agentRef.current?.renameSession(title),
    compact: (instructions) => compact(instructions),
    branchSession: forkSession,
    slashCommands: () =>
      agentRef.current?.getSlashCommands() ?? Promise.resolve([]),
    // 手机页取数都读 agent 手上那份列表（压缩后的上下文）：首屏尾段（`limit`）、
    // 重连补差（`since`）、滚到顶往回翻（`before` + `limit`）三种窗口原样交给
    // SDK，切片与 `hasMore` / `anchorLost` 都由它判。分页是 2026-11-06 起远控页
    // 也有的能力，所以这里不能只认前两种。
    messagePage: (window) =>
      agentRef.current?.getMessagePage(window) ??
      Promise.resolve({ messages: [] }),
    currentThread: () =>
      Promise.resolve([...(agentRef.current?.messages ?? [])]),
    threadSummary: () =>
      agentRef.current?.getThreadSummary() ?? { messageCount: 0 },
  });

  // `initializeAgent` reads this ref when it runs, which is always in an effect
  // — after this render. `notify` is stable (the hook builds it once, over a sink
  // it creates once), so assigning it during render is enough to have it in place
  // before anything can call the agent.
  remoteNotifyRef.current = remoteControl.notify;

  const backgroundCurrentTask = useCallback(() => {
    void agentRef.current?.backgroundCurrentTask();
  }, []);

  const handleRewindSelect = useCallback(
    async (index: number) => {
      if (agentRef.current) {
        try {
          await agentRef.current.truncateHistory(index);
          refreshMessages();
          forceRemount();
        } catch (error) {
          logger.error("Failed to rewind:", error);
        }
      }
    },
    [forceRemount, refreshMessages],
  );

  const getRewindCheckpoints = useCallback(async () => {
    if (agentRef.current) {
      return await agentRef.current.getRewindCheckpoints();
    }
    return [];
  }, []);

  const getGatewayConfig = useCallback(() => {
    if (!agentRef.current) {
      return { baseURL: "" };
    }
    return agentRef.current.getGatewayConfig();
  }, []);

  const getModelConfig = useCallback(() => {
    if (!agentRef.current) {
      return { model: "", fastModel: "" };
    }
    return agentRef.current.getModelConfig();
  }, []);

  const getConfiguredModels = useCallback(() => {
    if (!agentRef.current) {
      return [];
    }
    return agentRef.current.getConfiguredModels().map((m) => m.name);
  }, []);

  const setModel = useCallback((model: string) => {
    if (agentRef.current) {
      void agentRef.current.setModel(model);
      setCurrentModelState(model);
    }
  }, []);

  // Listen for Ctrl+O hotkey to toggle collapse/expand state and ESC to cancel confirmation
  useInput((input, key) => {
    if (key.ctrl && input === "o") {
      // Use ref to get the current value to avoid stale closure
      const nextExpanded = !isExpandedRef.current;
      setIsExpanded(nextExpanded);
      isExpandedRef.current = nextExpanded;

      if (nextExpanded) {
        // Transitioning to EXPANDED: Freeze the current view
        // Incremental updates are skipped while expanded (isExpandedRef guard)
      } else {
        // Transitioning to COLLAPSED: Restore from agent's actual state
        refreshMessages();
      }
      // Force remount to ensure Static items re-render
      forceRemount();
    }

    if (key.ctrl && input === "t") {
      setIsTaskListVisible((prev) => !prev);
    }

    // Handle ESC key to cancel confirmation
    if (key.escape && isConfirmationVisible) {
      handleConfirmationCancel();
    }
  });

  const contextValue: ChatContextType = {
    messages,
    isLoading,
    isCommandRunning,
    isExpanded,
    focusView,
    toggleFocusView,
    prefersReducedMotion,
    isTaskListVisible,
    setIsTaskListVisible,
    isBtwActive,
    setIsBtwActive,
    queuedMessages,
    sessionId,
    sendMessage,
    askBtw,
    clearMessages,
    compact,
    showContextBreakdown,
    renameSession,
    branchSession,
    resumeSession,
    abortMessage,
    recallQueuedMessage,
    removeQueuedMessageById,
    latestTotalTokens,
    contextWindow,
    maxOutputTokens,
    currentModel,
    configuredModels,
    getConfiguredModels,
    setModel,
    isCompacting,
    compactionStream,
    mcpServers: mcpServerStatuses,
    connectMcpServer,
    disconnectMcpServer,
    reconnectMcpServer,
    setMcpServerEnabled,
    reauthorizeMcpServer,
    completeMcpAuthorization,
    clearMcpAuthorization,
    backgroundTasks,
    workflowRuns,
    getWorkflowAgentActivity,
    saveWorkflowScript,
    tasks,
    getBackgroundTaskOutput,
    stopBackgroundTask,
    slashCommands,
    hasSlashCommand,
    agentDefinitions,
    skills,
    hooks,
    permissionMode,
    setPermissionMode,
    remoteControl,
    planView,
    setPlanView,
    handlePlanCommand,
    exportTranscript,
    exportDialog,
    copyExportToClipboard,
    saveExportToFile,
    closeExportDialog,
    isConfirmationVisible,
    hasPendingConfirmations: confirmationQueue.length > 0,
    confirmingTool,
    showConfirmation,
    hideConfirmation,
    handleConfirmationDecision,
    handleConfirmationCancel,
    backgroundCurrentTask,
    remountKey,
    forceRemount,
    handleRewindSelect,
    getRewindCheckpoints,

    getGatewayConfig,
    getModelConfig,
    workingDirectory,
    version,
    workdir,
    reloadPlugins,
    notifyPluginChange,
    hint,
    modPanes,
    modFocusPaneId,
    setModFocusPaneId,
    modStatuses,
    modToasts,
    modRasterFrames,
    reportModPaneView,
    renderModPanel,
    renderModBand,
    renderModPromptHint,
    sendModPanelEvent,
  };

  return (
    <ChatContext.Provider value={contextValue}>{children}</ChatContext.Provider>
  );
};
