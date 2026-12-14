import type { McpServerStatus, PanelTab } from "../types";
import type { ContextBreakdown } from "wave-agent-sdk/types";

/** Shared panel-slot default width (also the fresh-group default below). */
export const PANEL_DEFAULT_WIDTH = 420;

/** File panel's tree column: default and bounds (spec 场景 1: 可拖拽、记住). */
export const FILE_TREE_DEFAULT_WIDTH = 240;
export const FILE_TREE_MIN_WIDTH = 140;
export const FILE_TREE_MAX_WIDTH = 420;

/**
 * 会话级 UI 状态快照 store（P3-B 统一契约）。
 *
 * 「某块 UI 状态属于哪个会话、何时恢复、何时失效」此前由各病点自造土办法
 * （panelGroupCache 模块级 Map、#2081 desktopHost WeakMap、a3043966 到达时
 * 盖章……）。本模块把 webview 侧的会话级快照收敛为一套存取代码。
 *
 * 注：#2081 context-usage 缓存不收编——usage 是 host 对 CLI 事件流的跨进程重
 * 放（cache-before-pane-check + 绑 pane 时 replay），webview 只有 live 显示
 * 态（切会话清空即可），无「跨会话存活需恢复」的 webview 层快照。
 *
 * ## key 维度
 *
 * 键 = 会话键（groupKey 语义）：已绑定会话用 sessionId，未绑定的新会话用
 * `new:<paneId>`（首个消息绑定会话后经 move 迁移到 sessionId）。不用
 * workdir：同一目录可开多个会话，各会话的面板布局互不相干，会话是 UI 状态
 * 的最小归属单位。
 *
 * ## 失效规则
 *
 * pruneSessionUi 由 DesktopApp 在会话树/分屏更新时调用：owner 消失（会话被
 * 删、pane 被拆）的键整体删除；仅隐藏（后台会话）的键保留——折叠面板、预
 * 览 URL、forward 引用等都随会话存活，直到会话消失。
 *
 * ## 写入纪律
 *
 * 组件持有 useState mirror；「何时恢复/写回」的编排（换会话 swap effect、
 * 每次渲染后的快照 sync effect）留在 ChatApp——它们与 React 提交时序强耦
 * 合，不适合下沉。store 只回答「存哪、怎么存、何时失效」。**禁止直接
 * mutate 缓存对象**（先例 #2049 的 patchCachedTabUrl 与 forward 即时写都
 * 是土办法）：一律走 set/patch，为将来换持久化/订阅机制留单一咽喉。
 */

/** 本会话在 remote host 上的端口转发引用（preview 面板场景 18）。 */
export interface RemoteForwardRef {
  host: string;
  remotePort: number;
  /** The original remote URL the user clicked (kept for comment rewriting). */
  originalUrl: string;
  /** Matches the desktopForwardPortResult reply; stale replies are dropped. */
  requestId: string;
}

/** 项目设置快照（.wave/settings.json 合并后的 enabledPlugins）。 */
export interface ProjectSettingsSnapshot {
  enabledPlugins: Record<string, boolean>;
}

/**
 * 侧聊里的一轮问答（spec commands/btw-command.md「Webview 端继续提问」）。
 *
 * 段内追问是**无状态重放**：每轮都是一次独立的一轮 fork，界面把本段已完成的
 * 轮次作为历史随请求带上，SDK 把它们接在该段冻结的父对话前缀之后。所以面板只
 * 需要按顺序攒住每一轮，不需要维持一个长会话对象。
 */
export interface BtwTurn {
  /** 该轮请求的标识：回包/流式分片按它归位（重复问同一句也分得清）。 */
  requestId: string;
  question: string;
  answer: string;
  /** 该轮请求在途（含流式输出中）。 */
  loading: boolean;
  /** 已收到首个 content 分片，此后交给内容的文本覆盖思考阶段的累积。 */
  contentStarted: boolean;
  /** 该轮以错误收尾（答案位置是错误文案，不进入后续历史）。 */
  failed: boolean;
}

/**
 * `/btw` 一段侧聊的状态（spec commands/btw-command.md「侧聊分段与上下文冻结」与
 * 「Webview 端继续提问」）。
 *
 * 面板属于**发起它的那个对话**：切走只是隐去，切回来原样恢复——包括还在
 * `loading` 的那轮（后台请求不中断，流式尾部接着更新）。所以它必须留在会话快照
 * 里，而不是组件本地 useState。**关闭即丢弃**（面板整个移除、宿主侧同时释放该段
 * 冻结的前缀并中止在途请求），再打开是新的一段；所以这里只在面板存在时存在，
 * 不再需要 `visible` 这类"隐去"状态。
 */
export interface BtwPanelState {
  /**
   * 这一段侧聊的标识：段内每轮随 `askBtw` 发给宿主，引擎据此复用同一份冻结的
   * 父对话前缀；关闭后重新打开换新值。
   */
  segmentId: string;
  turns: BtwTurn[];
  /** 面板输入框里的草稿（随会话保留，切走再回来还在）。 */
  draft: string;
}

/**
 * 上下文卡的构成报告（spec desktop/desktop-session-rail.md 场景 85–86）。
 *
 * 报告**按会话存**：它是宿主对「这条会话此刻的上下文构成」的一次取数结果，归属
 * 单位与会话同级 —— 切到哪条就读哪条那一格，切回看过的会话先看它自己那份，会话
 * 被删时随快照一起失效。
 *
 * 与 #2081 的 context-usage 缓存不是一回事：那个是宿主对 CLI 事件流的跨进程回放
 * （cache-before-pane-check），webview 侧只是 live 显示态；这里是**一条按需 RPC
 * 的结果**，只服务界面，没有回放源，所以收编在会话快照里。
 */
export interface ContextBreakdownSnapshot {
  breakdown: ContextBreakdown;
}

/**
 * 连接器卡（MCP 服务器状态）在这条会话上的一份快照（spec
 * desktop/desktop-session-rail.md 场景 27–29）。
 *
 * 为什么按会话存：MCP 集合是**会话维度**的 —— 项目级 MCP 读
 * `<会话起点目录>/.mcp.json`（`mcpManager` 的 `scope: "project"`），同一台主机上
 * 不同项目目录、不同工作树的会话本来就不同；而同一台主机上换个会话看起来「什么都没
 * 变」，所以按主机判会把它当成没切。归属单位与会话同级：切到哪条读哪条那一格，切回
 * 看过的会话先看它自己那份，会话被删时随快照一起失效。
 *
 * 缺省 = 这条会话还没取到过 —— 连接器卡走「没有内容」那一档（整卡不渲染），不是
 * 「零个连接器」。
 */
export interface McpServersSnapshot {
  servers: McpServerStatus[];
}

/** 单个会话的 UI 状态快照。新字段按「折叠状态（80db706b）/ 预览 URL（#2049）
 *  的先例」直接加在这里——声明即纳入快照/恢复/失效的全套机制。 */
export interface SessionUiState {
  /** Open panel tabs in tab order (multi-instance kinds may repeat). */
  checked: PanelTab[];
  /** Shared panel-slot width (tabbed layout: one slot, one width). */
  panelWidth: number;
  /**
   * True once the user manually dragged the shared slot width off its default.
   * A slot never dragged auto-fills the space beyond the conversation's minimum
   * when the panel opens (spec desktop-right-panel.md 场景 7-9); a manual one keeps
   * its width from then on.
   */
  panelWidthManual: boolean;
  /** Currently active tab id; null when no tab is open. */
  activePanel: string | null;
  /**
   * Whether the panel slot is expanded for this session (spec
   * desktop-right-panel.md「展开/折叠」场景 10: 折叠/展开逐会话记忆，与 tab 集合/
   * 宽度同级). Collapsing hides the slot but keeps the open tabs mounted, so a
   * session collapsed with tabs open must come back collapsed after a switch.
   */
  panelExpanded: boolean;
  /** Plan panel markdown (ExitPlanMode content); null = no plan yet. */
  planContent: string | null;
  /**
   * Diff panel: whether the sidebar (file tree, with the commit list under it)
   * is shown (spec desktop-right-panel.md「文件树与导航」场景 4: 显隐状态随会话面板
   * 记忆保留). The narrow-width auto-hide is layout-only and never writes here.
   */
  diffTreeVisible: boolean;
  /**
   * File panel: whether the directory tree (left column) is shown. Same
   * per-session memory rule as the diff panel's sidebar (spec
   * desktop-file-panel.md「文件面板工作区目录树」scenario 1).
   */
  fileTreeVisible: boolean;
  /** File panel: tree column width in px, remembered per session. */
  fileTreeWidth: number;
  /**
   * Diff panel: which viewing range is selected for this session — the
   * fork-point base ("all"), `HEAD` ("uncommitted"), or one commit of the
   * session's range (spec desktop-diff-panel.md「差异面板查看范围」场景 5: 随会话
   * 记忆，切走切回保持；某 commit 在当前仓库不存在时回落 "all"，见「提交选择」
   * 场景 5).
   */
  diffSelection: DiffSelection;
  /**
   * This session's remote port forward (scenario 18). The tunnel is owned by
   * the session, not the pane: it survives panel close, host switches, pane
   * rebinding and unmount/remount — only session deletion, ssh process death
   * or app exit release it. Display bookkeeping only.
   */
  forward: RemoteForwardRef | null;
  /** Last forward failure for this session, shown in the preview stub. */
  forwardError: string | null;
  /**
   * `/btw` side-question panel of this session (spec commands/btw-command.md
   * 场景 14 与「侧聊分段与上下文冻结」). Null = no panel (closing discards the
   * segment). Kept here — not in ChatApp's local state — so switching
   * conversations only hides it and switching back restores it, in-flight
   * request included.
   */
  btwPanel: BtwPanelState | null;
  /**
   * 上下文卡的构成报告（场景 85–86）。缺省 = 这条会话还没取到过 —— 卡走单色用量
   * 条，不是「用了 0%」。取数失败**不写**这里（保留上一次那份，见场景 86）。
   */
  contextBreakdown?: ContextBreakdownSnapshot;
  /**
   * 连接器卡的 MCP 服务器列表（场景 27–29）。缺省 = 这条会话还没取到过；宿主推来
   * 的 `mcpServersUpdate` 也落在它所属会话的这一格上（不是「最后收到的那一份」）。
   */
  mcpServers?: McpServersSnapshot;
}

export type SessionUiKey = string;

/**
 * The diff panel's viewing range. One value, three mutually exclusive kinds —
 * a commit selection and the two named ranges can never be active at once.
 */
export type DiffSelection =
  | { kind: "all" }
  | { kind: "uncommitted" }
  | { kind: "commit"; sha: string };

/** Stable identity of a selection, for comparing what was asked vs. what is now. */
export function diffSelectionKey(selection: DiffSelection): string {
  return selection.kind === "commit"
    ? `commit:${selection.sha}`
    : selection.kind;
}

export function emptySessionUiState(): SessionUiState {
  return {
    checked: [],
    panelWidth: PANEL_DEFAULT_WIDTH,
    panelWidthManual: false,
    activePanel: null,
    panelExpanded: false,
    planContent: null,
    diffTreeVisible: true,
    fileTreeVisible: true,
    fileTreeWidth: FILE_TREE_DEFAULT_WIDTH,
    diffSelection: { kind: "all" },
    forward: null,
    forwardError: null,
    btwPanel: null,
  };
}

/** Patch 对象或基于当前状态的 updater（返回要合并的部分字段）。 */
export type SessionUiPatch = Partial<SessionUiState>;

class SessionUiStore {
  private cache = new Map<SessionUiKey, SessionUiState>();

  // projectSettings 快照区：**workdir 维度**（与上方会话键区分开的另一张
  // Map）。项目设置本身按项目作用域（.wave/settings.json 随目录走），同一
  // 目录的多个会话共享同一份，会话不是它的归属单位——a3043966 的 chatReducer
  // 单槽 stamp（到达时盖章）迁入于此，key 由 store 统一管理。条目极小且以
  // webview 实例一生访问过的目录数为上界，随实例销毁整体释放。
  private projectSettingsByWorkdir = new Map<string, ProjectSettingsSnapshot>();

  getProjectSettings(workdir: string): ProjectSettingsSnapshot | undefined {
    return this.projectSettingsByWorkdir.get(workdir);
  }

  /** 回复落地且归属匹配当前目录时写入（ChatApp projectSettings 消费处）。 */
  setProjectSettings(workdir: string, snapshot: ProjectSettingsSnapshot): void {
    this.projectSettingsByWorkdir.set(workdir, snapshot);
  }

  get(key: SessionUiKey): SessionUiState | undefined {
    return this.cache.get(key);
  }

  /** 全量快照写入（ChatApp 的 state-sync effect 每次提交后调用）。 */
  set(key: SessionUiKey, state: SessionUiState): void {
    this.cache.set(key, state);
  }

  /** 局部写入；键尚无条目时以空组起底（先例：forward 请求即时落缓存）。 */
  patch(key: SessionUiKey, patch: SessionUiPatch): void {
    const prev = this.cache.get(key) ?? emptySessionUiState();
    this.cache.set(key, { ...prev, ...patch });
  }

  /**
   * 新会话桶迁移：`new:<paneId>` 的 setup（首个消息绑定会话前做的面板布局）
   * 搬到 sessionId 名下。目标键已有自己的条目时不搬（返回既有条目）；
   * 「何时允许迁移」（仅首个消息绑定会话那一次）由调用方判断。返回目标键
   * 生效的条目（无则 undefined）。
   */
  move(from: SessionUiKey, to: SessionUiKey): SessionUiState | undefined {
    const existing = this.cache.get(to);
    if (existing) return existing;
    const group = this.cache.get(from);
    if (group) {
      this.cache.set(to, group);
      this.cache.delete(from);
    }
    return group;
  }

  /** 失效清理：owner 消失的键整体删除（见模块头「失效规则」）。 */
  prune(keepKeys: Set<string>): void {
    for (const key of [...this.cache.keys()]) {
      if (!keepKeys.has(key)) this.cache.delete(key);
    }
  }

  /**
   * 按 forward requestId 反查归属会话键（desktopForwardPortResult 回复的
   * 归属匹配：tunnel 属于会话而非 pane，晚到的回复仍更新所属会话的缓存）。
   */
  keyByForwardRequestId(requestId: string): SessionUiKey | undefined {
    for (const [key, state] of this.cache) {
      if (state.forward?.requestId === requestId) return key;
    }
    return undefined;
  }

  /**
   * 按回包的归属键反查**在途**轮次的会话键（`btwStream` / `btwResponse` /
   * `btwError` 回包不带 session）。优先 requestId；宿主没回填时退回「在途 + 问题
   * 文本相同」——已发布的旧版 CLI / 远控中继仍走这一条。
   *
   * 查不到 = 那段侧聊已被关闭（关闭即丢弃）或从未发起，回包一律丢弃。切走对话时
   * 仍在途的那条照样查得到——它的答案落回自己所属的会话，切回来即可见
   * （spec commands/btw-command.md「Webview 端继续提问」场景 7）。
   */
  keyByBtwReply(
    requestId: string | undefined,
    question: string,
  ): SessionUiKey | undefined {
    for (const [key, state] of this.cache) {
      const turns = state.btwPanel?.turns;
      if (!turns) continue;
      const hit = turns.some((turn) => {
        if (!turn.loading) return false;
        return requestId
          ? turn.requestId === requestId
          : turn.question === question;
      });
      if (hit) return key;
    }
    return undefined;
  }
}

export const sessionUi = new SessionUiStore();

/** 旧名兼容（tests/DesktopApp 既有 import）：失效清理的具名导出。 */
export function prunePanelGroupCache(keepKeys: Set<string>): void {
  sessionUi.prune(keepKeys);
}
