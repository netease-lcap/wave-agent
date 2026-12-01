import type {
  ChatState,
  ChatAction,
  Message,
  MessageBlock,
  TextBlock,
  ToolBlock,
  NoticeBlock,
} from "../types";
import { pinSessionTitle } from "../utils/session";

/**
 * 让编辑态跟着队列走：队列里已经没有这条消息时，`editingQueuedId` 必须一起
 * 置空。留着的话输入框处于「幽灵编辑态」——回车走的是 `updateQueuedMessage`
 * （发给一条已不存在的队列项，正文发不出去），紧接着的清空把用户刚打的字一起
 * 带走（2026-12-01 报障：编辑途中队列消息自己派发了，续写的内容回车即丢）。
 *
 * 队列消息出队的来源不止一个（SDK 派发、删除、别的窗口、宿主快照），所以判据
 * 放在这里，任何一条队列更新路径都自愈。
 */
const keepEditingQueuedIdInQueue = (
  editingQueuedId: string | null,
  queuedMessages: ChatState["queuedMessages"],
): string | null =>
  editingQueuedId && queuedMessages.some((qm) => qm.id === editingQueuedId)
    ? editingQueuedId
    : null;

export const initialState: ChatState = {
  messages: [],
  tasks: [],
  backgroundTasks: [],
  workflowRuns: [],
  isTaskListCollapsed: false,
  isQueueCollapsed: true,
  editingQueuedId: null,
  isStreaming: false,
  isCompacting: false,
  isRestoring: false,
  loadingStage: null,
  isCommandRunning: false,
  shouldClearInput: false,
  sessions: [],
  currentSession: undefined,
  sessionsLoading: false,
  pendingConfirmations: [],
  // 会话列表的状态标记（远控 Web 页）：读不到任何状态时不标任何对话——空集是
  // 「没有对话在等 / 没有对话在跑」，与 undefined 区分开（后者是宿主没给）。
  sessionStatus: { waiting: [], running: [] },
  // 机器侧最近打开的工作目录（远控 Web 页「新建会话」）：会话全删光之后它是
  // 唯一还记得旧目录的来源，与活会话派生的目录合并后进弹窗。
  recentWorkdirs: [],
  queuedMessages: [],
  // Dialog state
  activeDialog: null,
  configurationData: undefined,
  configurationError: undefined,
  projectSettings: undefined,
  // Mirror of the last accepted projectSettings reply: the value plus the
  // workdir it belongs to (host 归属键原样带回). Keyed snapshots live in
  // SessionUiStore (workdir 维度); this pair only feeds the 项目设置 view's
  // render-time guard (SettingsPage: mismatch = treat as unloaded).
  projectSettingsWorkdir: undefined,
  // Permission mode state
  permissionMode: "default",
  // Attached images state
  attachedImages: [],
  // Auth state
  isAuthenticated: false,
  // 凭据形态：初始未知（undefined = 宿主还没答）。卡片/发送入口用
  // `resolveCredentialKind` 统一归一，不直接读这里。
  credential: undefined,
  initialized: false,
  // 只有 SET_INITIAL_STATE 会置真（见 types/index.ts 的同名字段注释）——预填提示词
  // 等它翻转后才写，避免写进「authStatus 已到、快照未到」的半就绪窗口被快照重置。
  initialStateReceived: false,
  workdir: undefined,
};

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "SET_MESSAGES": {
      return {
        ...state,
        messages: action.payload,
        currentSession: pinSessionTitle(state.currentSession, action.payload),
      };
    }
    case "PREPEND_MESSAGES": {
      // 上翻取更早：接在列表前面。按 id 去重，且**不动** currentSession 的标题
      // 锚定——更早的页不该改写会话标题（它是首条用户消息决定的）。
      const seen = new Set(state.messages.map((m) => m.id));
      const incoming = action.payload.filter((m) => !seen.has(m.id));
      if (incoming.length === 0) return state;
      return { ...state, messages: [...incoming, ...state.messages] };
    }
    case "SET_TASKS":
      return {
        ...state,
        tasks: action.payload,
        // Auto-expand task list when tasks are first created
        isTaskListCollapsed:
          state.tasks.length === 0 && action.payload.length > 0
            ? false
            : state.isTaskListCollapsed,
      };
    case "SET_BACKGROUND_TASKS":
      return { ...state, backgroundTasks: action.payload };
    case "SET_WORKFLOW_RUNS":
      return { ...state, workflowRuns: action.payload };
    case "TOGGLE_TASK_LIST_COLLAPSE":
      return {
        ...state,
        isTaskListCollapsed: !state.isTaskListCollapsed,
      };
    case "SET_TASK_LIST_COLLAPSED":
      return {
        ...state,
        isTaskListCollapsed: action.payload,
      };
    case "TOGGLE_QUEUE_COLLAPSE":
      return {
        ...state,
        isQueueCollapsed: !state.isQueueCollapsed,
      };
    case "START_STREAMING":
      return {
        ...state,
        isStreaming: true,
      };
    case "END_STREAMING":
      return {
        ...state,
        isStreaming: false,
      };
    case "SET_COMPACTING":
      return {
        ...state,
        isCompacting: action.payload,
      };
    case "SET_LOADING_STAGE":
      // 同值不换新对象：阶段文案会在同一步骤里被重复推（例如连接阶段每换一个
      // 目标都重报一次），无谓的重渲染没有意义。
      if (state.loadingStage === action.payload) return state;
      return {
        ...state,
        loadingStage: action.payload,
      };
    case "INPUT_CLEARED":
      return {
        ...state,
        shouldClearInput: false,
      };
    case "SET_SESSIONS":
      return {
        ...state,
        sessions: action.payload,
        sessionsLoading: false,
      };
    // 会话列表的两类标记（远控 Web 页）：两个集合一起给——它们是同一次重读的
    // 两半（待确认来自 listPendingPermissions、忙闲来自会话注册表），分开给会让
    // 没变的那一半在到达时被清空。
    case "SET_SESSION_STATUS":
      return {
        ...state,
        sessionStatus: action.payload,
      };
    case "SET_RECENT_WORKDIRS":
      return {
        ...state,
        recentWorkdirs: action.payload,
      };
    case "SET_CURRENT_SESSION": {
      const session = action.payload;
      if (!session) {
        return { ...state, currentSession: undefined };
      }
      // The backend pushes a currentSession without firstMessage on session
      // switch, but the sessions list carries the authoritative firstMessage
      // (from JSONL). Backfill it so the header title stays consistent with the
      // session list. New sessions (not yet in the list) keep an empty
      // firstMessage so getSessionTitle falls back to deriving from messages.
      // Same for customTitle: the pushed session may predate a rename, and the
      // sessions list (from listSessions → JSONL custom-title entry) is the
      // authoritative copy — without this the header would lose the custom
      // title after a pane/session switch or a plugin-host reload.
      let currentSession = session;
      const existing = state.sessions.find((s) => s.id === session.id);
      if (existing && (!session.firstMessage || !session.customTitle)) {
        currentSession = {
          ...session,
          firstMessage: session.firstMessage || existing.firstMessage,
          customTitle: session.customTitle || existing.customTitle,
        };
      }
      return { ...state, currentSession };
    }
    case "RENAME_SESSION": {
      const { sessionId, title } = action.payload;
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === sessionId ? { ...s, customTitle: title } : s,
        ),
        currentSession:
          state.currentSession?.id === sessionId
            ? { ...state.currentSession, customTitle: title }
            : state.currentSession,
      };
    }
    case "SET_SESSIONS_LOADING":
      return {
        ...state,
        sessionsLoading: action.payload,
      };
    case "SHOW_CONFIRMATION":
      return {
        ...state,
        pendingConfirmations: [...state.pendingConfirmations, action.payload],
      };
    case "HIDE_CONFIRMATION":
      return {
        ...state,
        pendingConfirmations: state.pendingConfirmations.filter(
          (c) => c.confirmationId !== action.payload,
        ),
      };
    case "SHOW_DIALOG":
      return {
        ...state,
        activeDialog: action.payload.type,
      };
    case "HIDE_DIALOG":
      return {
        ...state,
        activeDialog: null,
        configurationError: undefined,
      };
    case "SET_AUTHENTICATED":
      return {
        ...state,
        isAuthenticated: action.payload,
        initialized: true,
      };
    case "SET_CREDENTIAL":
      return {
        ...state,
        credential: action.payload,
      };
    case "SET_CONFIGURATION_ERROR":
      return {
        ...state,
        configurationError: action.payload,
      };
    case "SET_CONFIGURATION_DATA":
      return {
        ...state,
        configurationData: action.payload,
        configurationError: undefined,
      };
    case "SET_PROJECT_SETTINGS":
      return {
        ...state,
        projectSettings: {
          enabledPlugins: action.payload.enabledPlugins,
        },
        // Mirror write: only reached for replies whose attribution workdir
        // matched the pane's current workdir (ChatApp 过期即弃已过滤)，workdir
        // 原样落镜像供 SettingsPage 渲染期守卫比对。
        projectSettingsWorkdir: action.payload.workdir,
      };
    case "SET_INITIAL_STATE": {
      // keepMessages = 这次没有列表可给（宿主恢复还在路上 / 现取失败）。这份快照
      // 只为更新其余字段，列表必须保留 webview 手里那份 —— 换成空列表会把「暂时
      // 给不出」显示成「这条会话没了」。
      const messages = action.payload.keepMessages
        ? state.messages
        : action.payload.messages;
      const initialQueuedMessages = action.payload.queuedMessages || [];
      return {
        ...state,
        messages,
        tasks: action.payload.tasks || [],
        isTaskListCollapsed:
          action.payload.isTaskListCollapsed !== undefined
            ? action.payload.isTaskListCollapsed
            : state.isTaskListCollapsed,
        isStreaming:
          action.payload.isStreaming !== undefined
            ? action.payload.isStreaming
            : state.isStreaming,
        isCommandRunning:
          action.payload.isCommandRunning !== undefined
            ? action.payload.isCommandRunning
            : state.isCommandRunning,
        // A session switch must not inherit the previous session's compaction
        // hint; the host pushes the activated session's own state (or omits
        // it, meaning "not compacting").
        isCompacting: action.payload.isCompacting ?? false,
        // Same for the desktop restore overlay: each host push carries the
        // current restore state, defaulting to "not restoring".
        isRestoring: action.payload.isRestoring ?? false,
        // 进度文案跟着加载态生灭：没有加载态就没有承载它的位置，留着会让下一次
        // 加载态一冒头就顶着上一轮的旧文案（宿主忘了清也能自愈）。
        loadingStage:
          (action.payload.isRestoring ?? false) ? state.loadingStage : null,
        sessions: action.payload.sessions || state.sessions || [],
        // Re-pin from the same-snapshot messages: hosts re-push the session
        // object without firstMessage on pane/webview re-init.
        currentSession: pinSessionTitle(
          action.payload.currentSession || state.currentSession,
          messages,
        ),
        configurationData:
          action.payload.configurationData || state.configurationData,
        pendingConfirmations: action.payload.pendingConfirmations || [],
        // 快照里没有这两组 id 时保留现值，而不是清空：缺席只说明宿主那份快照
        // 早于本字段（或该宿主根本没有会话列表），把它当「没有对话在等/在跑」
        // 会给出一个比事实更安静的画面。
        sessionStatus: action.payload.sessionStatus || state.sessionStatus,
        queuedMessages: initialQueuedMessages,
        // 快照里那份队列同样可能已经不含正在编辑的消息（切会话 / pane 重挂载）：
        // 同一份判据，别让上一份队列的编辑态跟过来。
        editingQueuedId: keepEditingQueuedIdInQueue(
          state.editingQueuedId,
          initialQueuedMessages,
        ),
        backgroundTasks: action.payload.backgroundTasks ?? [],
        workflowRuns: action.payload.workflowRuns ?? [],
        inputContent: action.payload.inputContent,
        selection: action.payload.selection,
        permissionMode: action.payload.permissionMode || state.permissionMode,
        attachedImages: action.payload.attachedImages || [],
        sessionsLoading: false,
        initialized: true,
        // 权威快照落地（预填提示词的写入闸门，见 ChatState 注释）。
        initialStateReceived: true,
        isAuthenticated:
          action.payload.isAuthenticated !== undefined
            ? action.payload.isAuthenticated
            : state.isAuthenticated,
        // 缺席（旧宿主）保留现值，与上面 isAuthenticated 同一口径。
        credential:
          action.payload.credential !== undefined
            ? action.payload.credential
            : state.credential,
        workdir:
          action.payload.workdir !== undefined
            ? action.payload.workdir
            : state.workdir,
      };
    }
    case "UPDATE_SELECTION":
      return {
        ...state,
        selection: action.payload,
      };
    case "SET_QUEUED_MESSAGES":
      // A queue arrives from another process, so "is it a list" is a runtime
      // question the type cannot answer. Writing an undefined here reaches
      // `QueuedMessageList`, throws on `.slice`, and takes the whole tree down
      // (no error boundary); keeping the current queue is also the honest
      // answer — a malformed update says nothing about the real queue.
      // 队列更新就把编辑态一并对齐：那条消息可能已经自己派发出去了
      // （见 keepEditingQueuedIdInQueue 注释）。
      const queuedMessages = Array.isArray(action.payload)
        ? action.payload
        : state.queuedMessages;
      return {
        ...state,
        queuedMessages,
        editingQueuedId: keepEditingQueuedIdInQueue(
          state.editingQueuedId,
          queuedMessages,
        ),
      };
    case "SET_EDITING_QUEUED_ID":
      return {
        ...state,
        editingQueuedId: action.payload,
      };
    case "SET_COMMAND_RUNNING":
      return {
        ...state,
        isCommandRunning: action.payload,
      };
    case "SET_PERMISSION_MODE":
      return {
        ...state,
        permissionMode: action.payload,
      };
    case "SET_WORKDIR":
      return {
        ...state,
        workdir: action.payload,
      };
    // Incremental update actions for streaming optimization
    case "APPEND_MESSAGE": {
      const messages = [...state.messages, action.payload];
      return {
        ...state,
        messages,
        // Hosts that deliver user messages incrementally (desktop, VSCE) never
        // route them through SET_MESSAGES, so the title pin must happen here
        // too — otherwise compaction wipes the derivation material.
        currentSession: pinSessionTitle(state.currentSession, messages),
      };
    }
    case "REMOVE_MESSAGE": {
      // Streamed attempt died mid-body and was re-issued without streaming: the
      // half message the host already rendered must go away rather than linger
      // above the real answer.
      const messages = state.messages.filter(
        (m) => m.id !== action.payload.messageId,
      );
      if (messages.length === state.messages.length) return state;
      return { ...state, messages };
    }
    case "TRUNCATE_MESSAGES": {
      // rewind：保留到 `messageId` 最后一次出现之前。用 lastIndexOf 与服务端
      // 同规则（压缩后同 id 会重复出现，用户看到的是最后一次那份），因此两边
      // 各自本地切完的结果一致。锚点不在列表里就 no-op —— 交回宿主的下一次快照。
      const index = state.messages
        .map((m) => m.id)
        .lastIndexOf(action.payload.messageId);
      if (index === -1) return state;
      return { ...state, messages: state.messages.slice(0, index) };
    }
    case "SET_INPUT_CONTENT":
      // 宿主刚把被回滚那条消息的草稿交回来（远控页唯一的携带方式，见
      // ChatAction 注释）。这里只认这一个值，不碰列表：截断由 TRUNCATE_MESSAGES
      // 单独做，两条回执字段各管一件事。
      return { ...state, inputContent: action.payload.content };
    case "UPDATE_STREAMING_CONTENT": {
      const { messageId, chunk, stage } = action.payload;
      const messageIndex = state.messages.findIndex((m) => m.id === messageId);
      if (messageIndex === -1) return state;

      const message = state.messages[messageIndex];
      const textBlockIndex = message.blocks.findIndex((b) => b.type === "text");

      let newBlocks: MessageBlock[];
      if (textBlockIndex === -1) {
        // No text block yet, append one
        const newTextBlock: TextBlock = {
          type: "text",
          content: chunk,
          stage,
        };
        newBlocks = [...message.blocks, newTextBlock];
      } else {
        // Append the delta chunk to the existing text block
        newBlocks = message.blocks.map((block, idx) => {
          if (idx === textBlockIndex && block.type === "text") {
            return {
              ...block,
              content: block.content + chunk,
              stage,
            } as TextBlock;
          }
          return block;
        });
      }

      const newMessages = state.messages.map((m, idx) => {
        if (idx === messageIndex) {
          return { ...m, blocks: newBlocks };
        }
        return m;
      });

      return {
        ...state,
        messages: newMessages,
      };
    }
    case "UPDATE_STREAMING_REASONING": {
      const { messageId, chunk, stage } = action.payload;
      const messageIndex = state.messages.findIndex((m) => m.id === messageId);
      if (messageIndex === -1) return state;

      const message = state.messages[messageIndex];
      const reasoningBlockIndex = message.blocks.findIndex(
        (b) => b.type === "reasoning",
      );

      let newBlocks: MessageBlock[];
      if (reasoningBlockIndex === -1) {
        // No reasoning block yet, append one. Record startTime so the UI can show
        // elapsed thinking time during streaming (SET_MESSAGES later overrides it
        // with the SDK's persisted value).
        const newReasoningBlock = {
          type: "reasoning" as const,
          content: chunk,
          stage,
          startTime: Date.now(),
          ...(stage === "end" ? { endTime: Date.now() } : {}),
        };
        newBlocks = [...message.blocks, newReasoningBlock];
      } else {
        // Append the delta chunk to the existing reasoning block, preserving
        // startTime and stamping endTime when the reasoning finishes.
        newBlocks = message.blocks.map((block, idx) => {
          if (idx === reasoningBlockIndex && block.type === "reasoning") {
            return {
              ...block,
              content: block.content + chunk,
              stage,
              startTime: block.startTime ?? Date.now(),
              ...(stage === "end"
                ? { endTime: block.endTime ?? Date.now() }
                : {}),
            };
          }
          return block;
        });
      }

      const newMessages = state.messages.map((m, idx) => {
        if (idx === messageIndex) {
          return { ...m, blocks: newBlocks };
        }
        return m;
      });

      return {
        ...state,
        messages: newMessages,
      };
    }
    case "UPDATE_TOOL_BLOCK": {
      const {
        messageId,
        id: toolBlockId,
        parametersChunk,
        ...rest
      } = action.payload;
      const messageIndex = state.messages.findIndex((m) => m.id === messageId);
      if (messageIndex === -1) return state;

      const message = state.messages[messageIndex];
      const toolBlockIndex = message.blocks.findIndex(
        (b) => b.type === "tool" && b.id === toolBlockId,
      );

      let newBlocks: MessageBlock[];
      if (toolBlockIndex === -1) {
        // Tool block doesn't exist yet, add it as a new block
        const newToolBlock: ToolBlock = {
          type: "tool",
          id: toolBlockId,
          name: rest.name || "",
          stage: rest.stage || "start",
          result: rest.result || "",
          // `success` stays absent until the `end` frame supplies it: the `start`
          // frame carries no verdict, and defaulting it to `false` made a brand-new
          // block look failed (red dot) instead of in-progress.
          ...rest,
          parameters: (rest.parameters || "") + (parametersChunk || ""),
        };
        newBlocks = [...message.blocks, newToolBlock];
      } else {
        // Update existing tool block
        newBlocks = message.blocks.map((block, idx) => {
          if (idx === toolBlockIndex && block.type === "tool") {
            const merged: ToolBlock = { ...block, ...rest };
            if (parametersChunk) {
              // Delta form (streaming): append the chunk to the accumulated parameters
              merged.parameters = (block.parameters || "") + parametersChunk;
            }
            return merged;
          }
          return block;
        });
      }

      const newMessages = state.messages.map((m, idx) => {
        if (idx === messageIndex) {
          return { ...m, blocks: newBlocks };
        }
        return m;
      });

      return {
        ...state,
        messages: newMessages,
      };
    }
    case "APPEND_NOTICE_BLOCK": {
      const { level, content } = action.payload;
      const newNoticeBlock: NoticeBlock = { type: "notice", level, content };

      // Append to the LAST message only if it is an assistant message — that
      // message is the current turn's in-flight reply. If the last message is
      // a user message (the previous turn's assistant already finished), the
      // error belongs BELOW that user message: create a new assistant message
      // to carry it instead of polluting the stale assistant from an earlier
      // turn (which surfaced the error above the latest user message).
      const lastMessage = state.messages[state.messages.length - 1];
      if (lastMessage && lastMessage.role === "assistant") {
        const newBlocks = [...lastMessage.blocks, newNoticeBlock];
        return {
          ...state,
          messages: state.messages.map((m, idx) =>
            idx === state.messages.length - 1 ? { ...m, blocks: newBlocks } : m,
          ),
        };
      }

      // Last message is a user message (or none yet). Create a new assistant
      // message to carry the notice instead of silently dropping it.
      const noticeMessage: Message = {
        id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
        role: "assistant",
        timestamp: new Date().toISOString(),
        blocks: [newNoticeBlock],
      };
      return {
        ...state,
        messages: [...state.messages, noticeMessage],
      };
    }
    // Bang output rides on user-message tool blocks via the generic
    // APPEND_USER_MESSAGE / UPDATE_TOOL_BLOCK actions (bash mode adds a
    // user message + bash tool block; no dedicated bang actions needed).
    default:
      return state;
  }
}
