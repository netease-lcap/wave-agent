/**
 * AgentBridge — wraps the SDK Agent and translates between the JSON-RPC-like
 * stdio protocol and Agent method calls / callbacks.
 *
 * Multi-tenant: maintains a Map<sessionId, {agent, storedConfig}> so a single
 * `wave --stdio` process can host multiple sessions. Session-scoped requests
 * carry `sessionId` on the JSON-RPC envelope for routing; global requests
 * (listSessions/searchFiles/auth/plugins) don't require it but may use it
 * for workdir fallback.
 *
 * Responsibilities:
 * - Route incoming requests to the appropriate Agent method (by sessionId)
 * - Translate AgentCallbacks into outgoing notifications (with sessionId)
 * - Implement the canUseTool permission flow over the stdio protocol
 * - Handle config updates by destroying and recreating the Agent
 */

import {
  Agent,
  type AgentCallbacks,
  type AgentOptions,
  type BackgroundTask,
  type BackgroundTaskSummary,
  type BtwHistoryTurn,
  type SerializableWorkflowRun,
  type Message,
  type PermissionDecision,
  OPERATION_CANCELLED_BY_USER,
  type PermissionMode,
  type ToolPermissionContext,
  type McpServerStatus,
  type Task,
  type QueuedMessage,
  type SessionMetadata,
  type McpServerConfig,
  type McpConfig,
  type Scope,
  type PartialHookConfiguration,
  isValidHookEvent,
  listSessions,
  listAllSessions,
  readRecentWorkdirs,
  rememberRecentWorkdir,
  forgetRecentWorkdir,
  setSessionCustomTitle,
  readSessionWorkdir,
  relocateSessionTranscript,
  type RelocateSessionResult,
  searchFiles,
  generateRandomName,
  getDefaultRemoteBranch,
  // 派生会话要不要另建工作树，取决于这个仓库的 worktree 是不是 hook 托管的
  // （spec commands/branch-command.md 场景 4）。
  hasWorktreeCreateHook,
  loadMergedWaveConfig,
  PromptHistoryManager,
  AuthService,
  PluginCore,
  validateWorktreeRemovalPath,
  type HostSurface,
  type SlashCommandInfo,
  type ConfiguredModel,
  loadUserConfigEnv,
  onHostNotice,
  loadWaveConfigFromFile,
  exportTranscriptArchive,
  describeTranscriptUnavailable,
  TranscriptUnavailableError,
  type TranscriptExportArchive,
  getUserConfigPaths,
  getProjectConfigPaths,
  readUserPreferenceView,
  updateUserPreferenceSettings,
  type UserPreferenceSettings,
  type UserPreferenceSettingsView,
  type AccountCredential,
  type SubagentConfiguration,
  type SkillMetadata,
  type ContextBreakdown,
  type ModSessionUsage,
  type PluginReloadResult,
  type RemoteControlSnapshot,
  type CompletionSnippet,
  type NextEditExcerpt,
  type NextEditHistoryEntry,
  type NextEditRegion,
  type NextEditSuggestion,
  normalizeEntrypoint,
  fetchArtifactGalleryList,
  fetchArtifactShareView,
  saveArtifactShare,
  revokeArtifact,
  searchArtifactMembers,
  type ArtifactShareMode,
  type UserImage,
  type ModPanelEventPayload,
  type ModPanelUpdatePayload,
  type ModStatusPayload,
  type ModToastPayload,
  type ModPromptFillRequest,
  type ModPromptReadRequest,
  type ModPromptSuggestRequest,
  type ModCopyRequest,
  type ModNoticePayload,
  type ModPaneLayout,
  type ModPaneViewPayload,
  type ModSurfaceMetrics,
  execFileAsyncHidden,
  isGitMissingError,
} from "wave-agent-sdk";
import { isFocusViewMode } from "wave-agent-sdk/constants";
import {
  type ClientNotificationMethod,
  type JsonRpcError,
  type RequestMethod,
  type ServerNotificationMethod,
  INVALID_PARAMS as PROTOCOL_INVALID_PARAMS,
  INTERNAL_ERROR as PROTOCOL_INTERNAL_ERROR,
  METHOD_NOT_FOUND as PROTOCOL_METHOD_NOT_FOUND,
} from "./protocol.js";
import { createHash } from "node:crypto";
import {
  type Dirent,
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import {
  createWorktree,
  deriveWorktreeInfo,
  getWorktreeChanges,
  removeWorktree,
  worktreeCreationBranch,
  type DerivedWorktree,
  type WorktreeSession,
} from "../utils/worktree.js";
import { logger } from "../utils/logger.js";
import {
  InvalidMessageWindowError,
  normalizeMessageWindow,
  type MessageWindow,
  type MessageWindowResult,
} from "../remote/messageWindow.js";
import {
  remoteWire,
  ringPercentOf,
  toBackgroundTaskSummaries,
} from "../remote/remoteNotifications.js";
import { getWorkspaceDiff } from "../utils/workspaceDiff.js";
import { installGitCredentialHelper } from "../utils/gitCredentialHelper.js";
import { readImagePreview } from "../remote/imagePreview.js";
import { readTextPreview } from "../remote/textPreview.js";
import type { RemoteControlController } from "../remote/remoteControlService.js";
import {
  hostSlashCommandsFor,
  parseHostSurface,
  toSlashCommandInfo,
} from "./hostSlashCommands.js";
import { messageForUi, messagesForUi } from "./uiPayload.js";

export type NotificationEmitter = (
  method: ServerNotificationMethod,
  params: unknown,
  sessionId?: string,
) => void;

export interface AgentBridgeOptions {
  emit: NotificationEmitter;
  /** Daemon transport only (`wave daemon stop`/`restart`): invoked by the
   * `shutdown` RPC after every session has been destroyed — the server tears
   * down its socket and exits. stdio mode leaves it unset, so `shutdown` is
   * "Method not found" there. */
  onShutdownRequest?: () => void;
  /** Daemon transport only. Remote control is a daemon-level concern (it owns
   * an outbound socket and a relay session); the bridge owns nothing here and
   * only routes the three `remoteControl*` RPCs to it, exactly as it routes
   * `shutdown` to `onShutdownRequest`. Unset ⇒ those RPCs report that remote
   * control is not enabled, which is the state on every stdio-mode process.
   *
   * Resolved on demand rather than passed as an object: the controller needs
   * this bridge to route the phone's requests back in, so the two are built in
   * a circle. Reading it when an RPC arrives — long after both exist — keeps
   * that circle from having to be broken with a placeholder. */
  remoteControl?: () => RemoteControlController | undefined;
}

interface InitializeParams {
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
   * Which host the session belongs to → the `app.entrypoint` attribute. A raw
   * string: it arrives over the wire, from hosts this process does not compile
   * against (the JetBrains plugin builds its own frames). Narrowed to the known
   * table below before it reaches the SDK.
   */
  entrypoint?: string;
}

// 会话级覆盖项：用户偏好（语言 / 上下文长度 / 自动记忆开关与频率）不在此层——
// 它们落用户级 ~/.wave/settings.json 经实时重载生效（getUserSettings /
// updateUserSettings），走覆盖层会永久遮蔽 settings.json 的实时值。
interface UpdateConfigParams {
  apiKey?: string;
  baseURL?: string;
  serverUrl?: string;
  defaultHeaders?: Record<string, string>;
  model?: string;
  fastModel?: string;
}

interface SearchFilesParams {
  query: string;
  maxResults?: number;
  workdir?: string;
}

/**
 * Why `relocateSessionTranscript` refused to move a session. A refusal is a
 * normal answer, not a protocol error — the desktop renders each reason as a
 * message and leaves the session exactly as it was:
 *
 * - `target_missing`: the destination directory does not exist (it was deleted
 *   or mistyped between the picker and the call).
 * - `busy`: this process still hosts a live agent for that session, which keeps
 *   appending to the old transcript path. The host destroys it first; seeing
 *   this means that step was skipped or had not finished.
 * - `not_found`: no transcript for that session in the given workdir or in any
 *   project directory on this host — nothing to move.
 */
export interface RelocateSessionRefusal {
  ok: false;
  reason: "target_missing" | "busy" | "not_found";
}

interface SessionEntry {
  agent: Agent;
  storedConfig: Partial<InitializeParams>;
  /**
   * The workdir the session was CREATED in — an immutable identity, unlike the
   * live `agent.currentWorkdir`, which drifts as the session `cd`s (bash tool
   * / worktree switches). Hosted-session consumers (destroy --remove-worktree's
   * worktree resolution, list) read this instead of the live value so a session
   * that moved out of its worktree into the main repo is still cleaned up at
   * the right place. Recovered from the transcript's creation-time metadata
   * header when the session is re-attached from disk after a daemon restart.
   */
  createdWorkdir: string;
  /**
   * The branch the worktree in `createdWorkdir` was CREATED on
   * (`worktree-<name>`), recorded once at initialize alongside it. Undefined
   * when the session was not created in a linked git worktree.
   *
   * Removal needs this snapshot because the worktree itself stops being a
   * record of it: `deriveWorktreeInfo` reads the worktree's HEAD, which an
   * in-session `git checkout <other-branch>` moves to a branch that belongs to
   * the user (and may hold commits reachable from nowhere else). Deleting that
   * one is the bug this snapshot prevents, and it is unrecoverable once
   * deleted — `git worktree list` has no memory of the original checkout
   * either (it reports each worktree's current HEAD too).
   */
  createdWorktreeBranch?: string;
  /**
   * True while `updateConfig` is tearing the session's agent down and rebuilding
   * it from the updated config — the entry stays in the registry (so the session
   * does not look deleted to a `wait` that is blocked on it) but has no usable
   * agent. Two consequences, both deliberate:
   *
   * - `listDaemonSessions` reports it as `isLoading: true`. The teardown aborts
   *   the in-flight turn, so the outgoing agent reads `isLoading: false` while the
   *   rebuild is still running; reporting that would let a `wait` print an idle
   *   snapshot for a session whose agent is mid-replacement. A waiter that keeps
   *   waiting is never wrong here — the rebuild is bounded, and if it fails the
   *   entry is dropped, so the waiter then gets a clear "no longer exists".
   * - State-changing RPCs refuse it (`requireSession`); a message sent to the
   *   outgoing agent would be silently lost. Read-only RPCs still work
   *   (`requireSessionForRead`) and see the outgoing agent's data, which is this
   *   same session's transcript.
   */
  transitioning?: boolean;
}

/**
 * Mutable holder so callbacks/canUseTool (created before Agent.create resolves)
 * can reference the agent and its registered sessionId after creation.
 * `registeredSessionId` is the sessionId the client knows about; it's used as
 * the envelope sessionId for outgoing notifications so the client's router can
 * demultiplex correctly. It's updated atomically when onSessionIdChange fires.
 */
interface SessionContext {
  agent?: Agent;
  registeredSessionId?: string;
}

/**
 * Entries the file panel's directory tree never shows (spec
 * desktop-file-panel.md「文件面板工作区目录树」scenario 3). A deny-list, not
 * "hide dotfiles": `.github/`, `.env`, `.wave/` are content the user browses
 * for. Only machine noise and VCS internals.
 */
const DIR_ENTRY_JUNK = new Set([
  ".git",
  ".svn",
  ".hg",
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
]);

/** Per-level cap for the tree (scenario 3: the rest collapses into one row). */
const DIR_ENTRY_MAX_PER_LEVEL = 200;

/**
 * Classify one directory entry as dir/file. Symlinks are followed so a linked
 * directory stays browsable; an entry we cannot stat (dangling link, vanished
 * between readdir and stat) returns null and is dropped — better a missing row
 * than a row that fails on every click.
 */
function direntType(parentDir: string, dirent: Dirent): "dir" | "file" | null {
  if (dirent.isDirectory()) return "dir";
  if (dirent.isFile()) return "file";
  if (!dirent.isSymbolicLink()) return null;
  try {
    return statSync(join(parentDir, dirent.name)).isDirectory()
      ? "dir"
      : "file";
  } catch {
    return null;
  }
}

export class AgentBridge {
  private sessions = new Map<string, SessionEntry>();
  /** 用户偏好写盘的串行队列（`updateUserSettings`）：stdio 请求是并发处理的，而写盘
   * 是「同步读 → await 异步写」的读-改-写，两笔并发写会互相覆盖（丢键）。见该方法
   * 的注释与 spec core/agent-config.md「设置页控件的保存时机」场景 9。 */
  private userSettingsWriteQueue: Promise<unknown> = Promise.resolve();
  /** Pending approval requests, keyed by requestId. Stored with the resolve +
   * context so a re-attached client can list and respond to them (daemon mode:
   * approvals outlive any single connection). */
  private pendingPermissions = new Map<
    string,
    {
      resolve: (decision: PermissionDecision) => void;
      sessionId?: string;
      context: ToolPermissionContext;
    }
  >();
  private permissionCounter = 0;
  /**
   * In-flight completion calls, keyed by envelope sessionId. Completion answers
   * a keystroke pause, so a newer request makes the previous one worthless —
   * superseding it here is what keeps "one in-flight request per editor" true
   * even when the host cannot cancel (spec
   * docs/specs/ide/code-completion.md: 同一时刻只允许一个补全请求在途).
   */
  private inFlightCompletions = new Map<string, AbortController>();
  /**
   * In-flight next-edit calls, same one-per-session rule and same reason as
   * completions. It also participates in the cross-capability exclusion from
   * `docs/specs/ide/next-edit-suggestion.md`: completion and next-edit never hold
   * an in-flight request at the same time, so one of them cannot answer into a
   * buffer the other has already rewritten.
   */
  private inFlightNextEdits = new Map<string, AbortController>();
  private emit: NotificationEmitter;
  private onShutdownRequest: (() => void) | undefined;
  private remoteControl:
    | (() => RemoteControlController | undefined)
    | undefined;
  private pluginCore: PluginCore | undefined;
  private pluginCoreWorkdir: string | undefined;

  constructor(options: AgentBridgeOptions) {
    this.emit = options.emit;
    this.onShutdownRequest = options.onShutdownRequest;
    this.remoteControl = options.remoteControl;
    // Mirror the user-level settings env WAVE_SERVER_URL into process.env
    // before any agent initializes. getAuthStatus (webviewReady →
    // pushInitialState) can run before the first agent, and AuthService falls
    // back to the default URL otherwise — refreshing a custom-domain token
    // against the wrong host 401s into a logged-out state.
    const userEnv = loadUserConfigEnv();
    if (userEnv.WAVE_SERVER_URL) {
      process.env.WAVE_SERVER_URL = userEnv.WAVE_SERVER_URL;
    }
    // 进程级一次性提示（私有化未授权 / 登录过期 / 配置文件解析失败）：这些来源
    // 都发生在任何会话绑定之前（启动、SSO 登录、定时轮询）或由进程自己持有的
    // 子系统发出，所以只能走不带 sessionId 的全局通知。SDK 侧已按来源去重、
    // 各来源在自己的成功路径上重新武装，这里原样转发三种 kind，宿主只负责展示。
    // stdio 与 daemon 共用本 bridge，所以订阅挂在构造处而不是某个传输分支里。
    onHostNotice((notice) => this.emit("hostNotice", notice));
  }

  // ── Public API ────────────────────────────────────────────────

  async handleRequest(
    method: RequestMethod,
    params: unknown,
    sessionId?: string,
  ): Promise<unknown> {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      // ── Lifecycle ──
      case "initialize":
        return this.initialize(p as unknown as InitializeParams);
      case "destroy":
        return this.destroy(sessionId, {
          removeWorktree: p.removeWorktree === true,
        });
      case "restoreSession":
        return this.restoreSession(p.sessionId as string, sessionId);
      case "listSessions":
        return this.listSessions(p.workdir as string | undefined, sessionId);
      case "listAllSessions":
        // Every project on this host (no session required) — the desktop's
        // /resume picker lists sessions the app never created, so it cannot use
        // the per-workdir listSessions.
        return this.listAllSessions();
      case "renameSession":
        // Host-level like listAllSessions: the target session may have no live
        // agent (the desktop renames sessions straight from its sidebar, and a
        // restored one is not running), so the id/workdir come from the caller
        // instead of the bound session.
        return this.renameSession(
          p.sessionId as string,
          p.workdir as string,
          p.title as string,
        );
      case "relocateSessionTranscript": {
        // Host-level for the same reason as renameSession: the session being
        // moved is normally NOT live (the desktop destroys it first), so the
        // three paths come from the caller. Validated here, where the params are
        // still `unknown` — a non-string would otherwise reach path handling.
        const { sessionId: targetId, fromWorkdir, toWorkdir } = p;
        if (
          typeof targetId !== "string" ||
          typeof fromWorkdir !== "string" ||
          typeof toWorkdir !== "string"
        ) {
          throw new RpcError(
            PROTOCOL_INVALID_PARAMS,
            "relocateSessionTranscript requires sessionId, fromWorkdir and toWorkdir (all strings)",
          );
        }
        return this.relocateSessionTranscript(targetId, fromWorkdir, toWorkdir);
      }
      case "getSessionInfo":
        return this.getSessionInfo(sessionId);
      case "listPendingPermissions":
        return this.listPendingPermissions();
      case "listDaemonSessions":
        return this.listDaemonSessions();
      case "shutdown":
        // Daemon-level graceful exit (`wave daemon stop` / `restart`): destroy
        // every session first (each agent saves its transcript and drains
        // auto-memory), then hand the process exit to the transport owner.
        // Only the daemon registers the hook — stdio has no such concept.
        if (!this.onShutdownRequest) {
          throw new RpcError(
            PROTOCOL_METHOD_NOT_FOUND,
            "Method not found: shutdown",
          );
        }
        await this.destroyAll();
        this.onShutdownRequest();
        return null;
      case "updateConfig":
        return this.updateConfig(p as unknown as UpdateConfigParams, sessionId);
      case "getConfiguredModels":
        return this.getConfiguredModels(sessionId);
      case "setModel":
        return this.setModel(p.model as string, sessionId);

      // ── User preferences (global — user-level ~/.wave/settings.json) ──
      // 设置页保存路径：用户偏好写文件后由 SDK 实时重载在各会话下一轮生效，
      // 不经 updateConfig 当 AgentOptions 覆盖层下发（见 protocol.ts 注释）。
      // 读回的是**生效值**（可能来自 Remote 组织下发/环境变量）+ 每键来源层。
      case "getUserSettings":
        return this.userSettingsView();
      case "updateUserSettings":
        return this.updateUserSettings(p as UserPreferenceSettings);

      // ── 视图档位（remote-control Web 页专用）──
      // 远控页没有设置页，但要读到**持久默认** `viewMode` 才知道首屏该不该折叠。
      // 刻意不给那一页开放 `getUserSettings` / `updateUserSettings`：后者是整个用户
      // 偏好的写面，手机端只需要这一个键（同 `removeWorktree` 不进白名单的道理）；
      // 而**写**这一端根本不提供——远控页换档只走 `/focus`（会话级、不落盘）。
      case "getViewMode":
        return this.getViewMode();

      // ── Messages ──
      case "sendMessage":
        return this.sendMessage(
          p as unknown as {
            text: string;
            images?: UserImage[];
            force?: boolean;
          },
          sessionId,
        );
      case "bang":
        return this.bang(p.command as string, sessionId);
      case "askBtw":
        return this.askBtw(
          p.question as string,
          sessionId,
          p.history as BtwHistoryTurn[] | undefined,
          p.requestId as string | undefined,
          p.segmentId as string | undefined,
        );
      case "closeBtw":
        return this.closeBtw(p.segmentId as string, sessionId);
      case "abortMessage":
        return this.abortMessage(
          {
            clearQueue: p.clearQueue as boolean | undefined,
            resumeQueue: p.resumeQueue as boolean | undefined,
          },
          sessionId,
        );
      case "clearMessages":
        return this.clearMessages(sessionId);
      case "branchSession":
        return this.branchSession(
          p.upToMessageId as string | undefined,
          sessionId,
          p.mode as "switch" | "interrupt" | "detach" | undefined,
          p.workdir as string | undefined,
        );
      case "rewindToMessage":
        return this.rewindToMessage(p.messageId as string, sessionId);
      case "listRewindCheckpoints":
        return this.listRewindCheckpoints(sessionId);
      case "deleteQueuedMessage":
        return this.deleteQueuedMessage(p.index as number, sessionId);
      case "updateQueuedMessage":
        return this.updateQueuedMessage(
          p.id as string,
          p.text as string,
          p.images as UserImage[] | undefined,
          sessionId,
        );
      case "deleteQueuedMessageById":
        return this.deleteQueuedMessageById(p.id as string, sessionId);
      case "getMessages":
        return this.getMessages(sessionId, {
          since: p.since as string | undefined,
          // 上翻取更早的锚点。漏了这一行，SDK 会退回「首屏」分支——每次都答
          // 同一份内存尾部，页面永远接不上更早的页（真机上表现为上翻到底反复
          // 要同一页、翻不动，压缩之前的历史一条都翻不出来）。
          before: p.before as string | undefined,
          // 大纲点未加载刻度时的起点锚点（含）。同样必须原样转进去：漏掉它，
          // SDK 会答一份尾页，页面「跳过去」实际落到了会话末尾。
          from: p.from as string | undefined,
          limit: p.limit as number | undefined,
        });
      case "getTranscriptOutline":
        return this.requireSession(sessionId).agent.getTranscriptOutline();

      // ── Remote control (daemon-level) ──
      // The daemon owns the outbound relay socket; the bridge only routes.
      case "remoteControlStatus":
      case "remoteControlConnect":
      case "remoteControlDisconnect":
        return this.remoteControlRequest(method, p);

      // ── Plugin mods ──
      // The mod itself runs in this process (spec ecosystem/plugin-mods.md); the
      // host is only carrying the user's click back to it, so this is a plain
      // hand-off with no host-side policy.
      case "modPanelEvent":
        return this.requireSession(sessionId).agent.handleModPanelEvent(
          p as unknown as ModPanelEventPayload,
        );
      // surface 报「摊开的是哪个面板、键盘在哪个」（spec「面板的显示与焦点」）：
      // 全量快照原样转交，引擎只存一组、后报的生效。
      case "modPaneView":
        return this.requireSession(sessionId).agent.setModPaneView(
          p as unknown as ModPaneViewPayload,
        );
      case "getModPanels": {
        const agent = this.requireSessionForRead(sessionId).agent;
        // 状态行顺手重放一次（spec「状态带、状态行与提示」）：`session.start` 里的
        // 推送比客户端注册会话更早，被 router 按 v1 语义丢掉；surface 挂上来要快照的
        // 这一刻正是把它们补回去的时机，否则「启动时贴一行、一直挂着」看不到。
        // toast 不重放：晚了就不该再弹。
        for (const payload of agent.getModStatuses()) {
          // 信封的 sessionId 用请求上这个（就是客户端注册过的那个），回包才认得
          // 它属于哪条会话。
          this.emit("modStatusUpdate", { ...payload, sessionId }, sessionId);
        }
        return agent.getModPanels();
      }
      // 树由 surface 拉取（spec「架构约束」）：每次请求都真跑一次 `ui.render`。
      // `placement` / `isFullscreen` 是「这一端把它摆在哪」（spec「在 IDE 插件里
      // 画」）：宿主原样转发，引擎把它放进 `e.props.placement` 与 `e.viewport`。
      case "modPanelRender": {
        // 摆法与量到的版面事实都原样转交（spec「`ui.render` 的 `e.props`」）：
        // surface 报什么，mod 的 `e.props` / `e.viewport` 就看见什么，中间不改写。
        const request = p as unknown as {
          modId: string;
          paneId: string;
        } & ModPaneLayout;
        return this.requireSession(sessionId).agent.renderModPanel(
          request.modId,
          request.paneId,
          {
            placement: request.placement,
            isFullscreen: request.isFullscreen,
            columns: request.columns,
            rows: request.rows,
            bodyColumns: request.bodyColumns,
          },
        );
      }
      // 输入框上方那条带走同一条拉取链路（spec「状态带、状态行与提示」）。
      case "modBandRender": {
        const metrics = p as ModSurfaceMetrics;
        return this.requireSession(sessionId).agent.renderModBand({
          columns: metrics.columns,
          rows: metrics.rows,
          bodyColumns: metrics.bodyColumns,
          isFullscreen: metrics.isFullscreen,
        });
      }
      // 输入框那行提示（spec「`PromptHint`：输入框那行提示」）：第四个渲染站点，
      // 与带同一条拉取链路 —— 每次请求真跑一遍点名了这个站点的 mod。单实例，
      // 回一行文本；空串是「这行不显示」。
      case "modPromptHintRender": {
        const hint = p as {
          isDraft?: boolean;
          isWorking?: boolean;
        } & ModSurfaceMetrics;
        return this.requireSession(sessionId).agent.renderModPromptHint(
          {
            isDraft: hint.isDraft === true,
            isWorking: hint.isWorking === true,
          },
          {
            columns: hint.columns,
            rows: hint.rows,
            bodyColumns: hint.bodyColumns,
            isFullscreen: hint.isFullscreen,
          },
        );
      }
      // surface 对一次 `$.prompt.fill` 的回答（spec「把草稿填进输入框」）：
      // 只用来把在等回执的那个 mod 放行，不产生别的状态。
      case "modPromptFillResult": {
        const request = p as { requestId?: string; filled?: boolean };
        if (typeof request.requestId === "string") {
          this.requireSessionForRead(sessionId).agent.resolveModPromptFill(
            request.requestId,
            request.filled === true,
          );
        }
        return;
      }
      // surface 对一次 `$.prompt.read` 的回答（spec「输入框里现在有什么」）：
      // 只有它知道输入框里此刻有什么，所以内容原样转交、这里不做判断。
      case "modPromptReadResult": {
        const request = p as {
          requestId?: string;
          text?: string;
          cursor?: number;
        };
        if (typeof request.requestId === "string") {
          this.requireSessionForRead(sessionId).agent.resolveModPromptRead(
            request.requestId,
            typeof request.text === "string" ? request.text : "",
            typeof request.cursor === "number" ? request.cursor : 0,
          );
        }
        return;
      }
      // surface 对一次 `$.prompt.suggest` 的回答（spec「输入框里的建议与焦
      // 点」）：摆没摆上只有输入框知道，这里只把在等回执的那个 mod 放行。
      case "modPromptSuggestResult": {
        const request = p as { requestId?: string; isShown?: boolean };
        if (typeof request.requestId === "string") {
          this.requireSessionForRead(sessionId).agent.resolveModPromptSuggest(
            request.requestId,
            request.isShown === true,
          );
        }
        return;
      }
      // 用户在输入框里做完一次编辑（spec「输入框里的建议与焦点」）：方向反过来
      // —— 宿主先说话，答案是插件改写后的草稿。`prompt.edit` 的链尾是「把这次
      // 编辑应用上去」，所以没插件注册时这里给的就是用户该看到的那份文本。
      case "promptEdit": {
        const event = p as {
          key?: unknown;
          text?: string;
          cursor?: number;
          start?: number;
          end?: number;
          inputText?: string;
        };
        const text = typeof event.text === "string" ? event.text : "";
        return this.requireSession(sessionId).agent.dispatchModPromptEdit({
          key: event.key,
          text,
          cursor: typeof event.cursor === "number" ? event.cursor : text.length,
          start: typeof event.start === "number" ? event.start : text.length,
          end: typeof event.end === "number" ? event.end : text.length,
          inputText: typeof event.inputText === "string" ? event.inputText : "",
        });
      }
      // surface 对一次 `$.ui.copy` 的回答（spec「剪贴板」）。
      case "modCopyResult": {
        const request = p as {
          requestId?: string;
          isCopied?: boolean;
          reason?: string;
        };
        if (typeof request.requestId === "string") {
          this.requireSessionForRead(sessionId).agent.resolveModCopy(
            request.requestId,
            request.isCopied === true,
            typeof request.reason === "string" ? request.reason : undefined,
          );
        }
        return;
      }

      // ── Permissions ──
      case "setPermissionMode":
        return this.setPermissionMode(p.mode as PermissionMode, sessionId);
      case "getPermissionMode":
        return this.getPermissionMode(sessionId);
      case "getPlanFile":
        return this.getPlanFile(sessionId);
      // 会话的附加目录（spec desktop/desktop-session-rail.md「环境卡的各行」）：
      // 环境卡列行用。只读 —— 加目录的唯一持久入口是配置里的
      // `permissions.additionalDirectories`。
      case "getAdditionalDirectories":
        return { directories: this.getAdditionalDirectories(sessionId) };
      // 远控页按需取图（spec「点消息里的图片路径看原图」）：路径来自消息正文、
      // 由用户在页面上点出来。会话在这里只用来确认调用方已经握手到某条活会话；
      // 判型（按解码后的真实容器）与压到单帧预算内都在 `imagePreview.ts` 里做，
      // 前台 CLI 那个宿主共用同一份实现。
      case "getImagePreview":
        this.requireSessionForRead(sessionId);
        return readImagePreview(typeof p.path === "string" ? p.path : "");

      case "getTextPreview":
        // 点消息里的文件路径看内容（spec remote/remote-web.md「点消息里的文件
        // 路径看内容」）：与取图同一条按需读取通道，判型换成「读出来是不是文本」。
        this.requireSessionForRead(sessionId);
        return readTextPreview(typeof p.path === "string" ? p.path : "");

      // ── MCP ──
      case "getMcpServers":
        return this.getMcpServers(sessionId);
      case "connectMcpServer":
        return this.connectMcpServer(p.serverName as string, sessionId);
      case "disconnectMcpServer":
        return this.disconnectMcpServer(p.serverName as string, sessionId);
      case "completeMcpAuthorization":
        return this.completeMcpAuthorization(
          p.serverName as string,
          p.value as string,
          sessionId,
        );
      case "reauthorizeMcpServer":
        return this.reauthorizeMcpServer(p.serverName as string, sessionId);
      case "clearMcpAuthorization":
        return this.clearMcpAuthorization(p.serverName as string, sessionId);
      case "removeMcpServer":
        return this.removeMcpServer(
          p.scope as "user" | "project",
          p.serverName as string,
          sessionId,
        );
      case "getMcpConfigPaths":
        return this.getMcpConfigPaths(sessionId);

      // ── Commands ──
      case "getSlashCommands":
        return await this.getSlashCommands(
          sessionId,
          parseHostSurface(p.surface),
        );
      case "getSubagentConfigurations":
        return this.getSubagentConfigurations(sessionId);
      case "getSkillMetadata":
        return this.getSkillMetadata(sessionId);
      case "getContextBreakdown":
        return this.getContextBreakdown(sessionId);
      case "getSessionUsage":
        return this.getSessionUsage(sessionId);
      case "exportTranscript":
        // `/export` 的归档形态（spec commands/export-command.md）。读的是**本进程
        // 所在机器**上的转录：远端会话的转录在远端盘上，主进程根本打不开它。
        return this.handleExportTranscript(
          {
            ...(typeof p.appVersion === "string" && p.appVersion
              ? { appVersion: p.appVersion }
              : {}),
            ...(typeof p.platform === "string" && p.platform
              ? { platform: p.platform }
              : {}),
          },
          sessionId,
        );
      case "deleteSkill":
        return this.deleteSkill(p.name as string, sessionId);
      case "deleteSubagent":
        return this.deleteSubagent(p.name as string, sessionId);
      case "getHooksByScope":
        return this.getHooksByScope(
          p.scope as "user" | "project" | "plugin",
          sessionId,
        );
      case "deleteHook":
        return this.deleteHook(
          p.scope as "user" | "project",
          p.hookName as string,
          sessionId,
        );

      // ── File / History (global — no session required) ──
      case "searchFiles":
        return this.searchFiles(p as unknown as SearchFilesParams, sessionId);
      case "writeArtifactFile":
        return this.writeArtifactFile(
          p as unknown as { name: string; contentBase64: string },
        );
      case "getPromptHistory":
        return this.getPromptHistory(
          p.workdir as string | undefined,
          sessionId,
        );
      case "searchPromptHistory":
        return this.searchPromptHistory(
          p.query as string,
          p.workdir as string | undefined,
          sessionId,
        );

      // ── Auth (global — no session required) ──
      case "getAuthStatus":
        return this.getAuthStatus();
      case "getAccountInfo":
        return this.getAccountInfo();
      case "login":
        return this.login(p.serverUrl as string | undefined);
      case "logout":
        return this.logout();
      case "installGitCredentialHelper":
        return installGitCredentialHelper();

      // ── 创作集（global — 账号级读写，无 session 要求）──
      // 桌面端整页与右侧预览面板共用这一组；HTTP 与 token 只留在本进程
      // （services/artifactGallery.ts），宿主不直连网络。
      case "artifactGalleryList":
        return fetchArtifactGalleryList();
      case "artifactShareView":
        return fetchArtifactShareView(p.slug as string);
      case "artifactShareSave":
        return saveArtifactShare({
          slug: p.slug as string,
          mode: p.mode as ArtifactShareMode,
          userIds: p.userIds as string[] | undefined,
          pinnedVersion: p.pinnedVersion as number | null | undefined,
        });
      case "artifactDelete":
        // SDK 侧这个导出仍叫 revokeArtifact（已发布的公共 API，不改名以免破坏
        // 调用方）；它发的就是整篇硬删除的 DELETE，语义见其文档注释。
        return revokeArtifact(p.slug as string);
      case "artifactMembersSearch":
        return searchArtifactMembers(
          (p.search as string | undefined) ?? "",
          p.limit as number | undefined,
        );

      // ── Memory files (settings UI — user-level ~/.wave/AGENTS.md,
      //    project-level <workdir>/AGENTS.md and the personal tier
      //    <workdir>/AGENTS.local.md) ──
      case "getAgentsContent":
        return this.getAgentsContent(
          p.scope as "user" | "project" | "local",
          p.workdir as string | undefined,
          sessionId,
        );
      case "setAgentsContent":
        return this.setAgentsContent(
          p.scope as "user" | "project" | "local",
          p.content as string,
          p.workdir as string | undefined,
          sessionId,
          // Omitted by hosts that predate the concurrency guard; `null` there
          // would mean "the file did not exist when I loaded it".
          p.expectedHash as string | null | undefined,
        );

      // ── Plugins (global — no session required) ──
      case "listPlugins":
        return this.listPlugins(p.workdir as string | undefined, sessionId);
      case "installPlugin":
        return this.installPlugin(
          p.pluginId as string,
          p.scope as Scope | undefined,
          p.workdir as string | undefined,
          sessionId,
        );
      case "uninstallPlugin":
        return this.uninstallPlugin(
          p.pluginId as string,
          p.scope as Scope | undefined,
          p.workdir as string | undefined,
          sessionId,
        );
      case "enablePlugin":
        return this.enablePlugin(
          p.pluginId as string,
          p.scope as Scope | undefined,
          p.workdir as string | undefined,
          sessionId,
        );
      case "disablePlugin":
        return this.disablePlugin(
          p.pluginId as string,
          p.scope as Scope | undefined,
          p.workdir as string | undefined,
          sessionId,
        );
      case "getProjectSettings":
        return this.getProjectSettings(
          p.workdir as string | undefined,
          sessionId,
        );
      case "getHooksConfig":
        return this.getHooksConfig(
          p.scope as "user" | "project" | undefined,
          p.workdir as string | undefined,
          sessionId,
        );
      case "getMcpConfig":
        return this.getMcpConfig(
          p.scope as "user" | "project" | undefined,
          p.workdir as string | undefined,
          sessionId,
        );
      case "setBuiltinPluginEnabled":
        return this.setBuiltinPluginEnabled(
          p.pluginId as string,
          p.enabled as boolean,
          p.scope as Scope | undefined,
          p.workdir as string | undefined,
          sessionId,
        );
      case "updatePlugin":
        return this.updatePlugin(
          p.pluginId as string,
          p.workdir as string | undefined,
          sessionId,
        );
      case "reloadPlugins":
        return this.reloadPlugins();
      case "listMarketplaces":
        return this.listMarketplaces(
          p.workdir as string | undefined,
          sessionId,
        );
      case "refreshMarketplaces":
        return this.refreshMarketplaces(
          p.workdir as string | undefined,
          sessionId,
        );
      case "addMarketplace":
        return this.addMarketplace(
          p.input as string,
          p.scope as Scope | undefined,
          p.workdir as string | undefined,
          sessionId,
        );
      case "removeMarketplace":
        return this.removeMarketplace(
          p.name as string,
          p.scope as Scope | undefined,
          p.workdir as string | undefined,
          sessionId,
        );
      case "updateMarketplace":
        return this.updateMarketplace(
          p.name as string | undefined,
          p.workdir as string | undefined,
          sessionId,
        );
      case "compact":
        return this.compact(
          p.customInstructions as string | undefined,
          sessionId,
        );

      // ── Background tasks ──
      case "getBackgroundTaskOutput":
        return this.getBackgroundTaskOutput(p.taskId as string, sessionId);
      case "stopBackgroundTask":
        return this.stopBackgroundTask(p.taskId as string, sessionId);
      case "backgroundCurrentTask":
        return this.backgroundCurrentTask(sessionId);

      case "getWorkflowRuns":
        return this.getWorkflowRuns(sessionId);
      case "getWorkflowAgentActivity":
        return this.getWorkflowAgentActivity(
          p.runId as string,
          p.agentIndex as number,
          sessionId,
        );
      case "stopWorkflowRun":
        return this.stopWorkflowRun(p.runId as string, sessionId);

      // ── Filesystem / Git / worktree (global — no session required) ──
      case "listDirectories":
        return this.listDirectories(p.dir as string | undefined);
      case "listDirectoryEntries":
        return this.listDirectoryEntries(p.dir as string | undefined);
      // ── 最近打开的工作目录（spec core/recent-workdirs.md）──
      // 机器级、与会话无关：文件就在这台机器上，谁问就回谁的。桌面端按主机
      // 各问一次，远控 Web 页问它连着的那个进程。
      case "getRecentWorkdirs":
        return { dirs: readRecentWorkdirs() };
      case "rememberRecentWorkdir":
        rememberRecentWorkdir(p.workdir as string);
        return null;
      // 移除（桌面端最近目录项上的「从列表移除」）。页面没有这个入口，所以它
      // 不在远控白名单里；桌面端移除时走自己的 stdio/隧道，落在这台机器上，
      // 否则下一次 `getRecentWorkdirs` 会把条目带回来。
      case "forgetRecentWorkdir":
        forgetRecentWorkdir(p.workdir as string);
        return null;
      case "listGitBranches":
        return this.listGitBranches(p.workdir as string | undefined);
      case "createWorktree":
        return this.createWorktreeSession(
          p as unknown as {
            workdir: string;
            baseBranch?: string;
            name?: string;
          },
        );
      case "getWorktreeChanges":
        return this.getWorktreeChanges(
          p as unknown as { path?: string; baseBranch?: string },
        );
      case "getSessionWorktreeChanges":
        return this.getSessionWorktreeChanges(sessionId);
      case "removeWorktree":
        return this.removeWorktreeSession(
          p as unknown as {
            path: string;
            branch: string;
            repoRoot: string;
            hookBased?: boolean;
          },
        );
      case "getWorkspaceDiff":
        return this.getWorkspaceDiff(
          p.workdir as string | undefined,
          p.commit as string | undefined,
          p.scope as string | undefined,
        );
      case "getCompletion":
        return this.getCompletion(
          p as unknown as {
            prefix?: string;
            suffix?: string;
            language?: string;
            filePath?: string;
            snippets?: CompletionSnippet[];
          },
          sessionId,
        );
      case "reportCompletionOutcome":
        return this.reportCompletionOutcome(
          p.outcome as "displayed" | "accepted",
          sessionId,
        );
      case "reportNextEditOutcome":
        return this.reportNextEditOutcome(
          p.outcome as "displayed" | "accepted",
          sessionId,
        );
      case "getNextEdit":
        return this.getNextEdit(
          p as unknown as {
            edits?: NextEditHistoryEntry[];
            region?: NextEditRegion;
            excerpt?: NextEditExcerpt;
            language?: string;
            filePath?: string;
          },
          sessionId,
        );

      default: {
        // Type-level exhaustiveness, both directions: a union member without a
        // `case` lands here as a non-`never` and fails to compile, and a `case`
        // naming something outside the union fails to compile at the `case`
        // itself. Runtime behaviour is unchanged — `method` can still be an
        // arbitrary string once the transport boundary cast it.
        const _exhaustive: never = method;
        throw new RpcError(
          PROTOCOL_METHOD_NOT_FOUND,
          `Method not found: ${method}`,
        );
      }
    }
  }

  handleNotification(method: ClientNotificationMethod, params: unknown): void {
    if (method === "permissionResponse") {
      const p = params as {
        requestId: string;
        decision: PermissionDecision;
      };
      // requestId is process-level unique; lookup doesn't need sessionId
      const entry = this.pendingPermissions.get(p.requestId);
      if (entry) {
        this.pendingPermissions.delete(p.requestId);
        entry.resolve(p.decision);
        // 这条请求从此不再是待审批 —— 告诉**所有**客户端，不只是答话的这个。
        // 审批卡是每个客户端各挂一份的（桌面端在 `pendingConfirmations` 里、
        // 手机那页在 `shownApprovals` 里），而这台机器上的请求只有一份：从手机
        // 上答掉的那几条，桌面窗口只能靠这条通知撤卡，否则用户从手机回来看到
        // 一叠已经答过的卡（点它只会发一条 requestId 已消失的 `permissionResponse`，
        // 上面那个 `if (entry)` 静默忽略）。放在 `resolve` 之后：答复本身先落地，
        // 撤卡失败/迟到都不影响回合继续（spec ui/confirm-ui.md「同一条审批只有
        // 一份，谁答都算数」）。
        this.emit(
          "permissionResolved",
          { requestId: p.requestId },
          entry.sessionId,
        );
        // 不带反馈的拒绝 = 用户关掉了确认卡（关闭键 / Esc），本轮在用户这边就
        // 结束：与桌面端 / VS Code / JetBrains 的 `denied → abortMessage()` 是
        // 同一条语义，也与 Claude Code 的 `cancelAndAbort`（无 feedback 直接
        // abort 整轮）一致。**带 message 的拒绝不中断**——那是用户给出理由后
        // 拒绝这一次工具调用，模型要照反馈继续或改问（spec
        // ui/confirm-ui.md 场景 2 / 5、remote/remote-web.md 场景 24）。
        // 中断本身不阻塞回包，失败（会话正被重建 / 已销毁）也不影响这次拒绝
        // 已经生效，因此静默。
        const rejectionFeedback = p.decision?.message?.trim();
        if (
          p.decision?.behavior === "deny" &&
          !rejectionFeedback &&
          entry.sessionId
        ) {
          const session = this.sessions.get(entry.sessionId);
          if (session && !session.transitioning) {
            session.agent.abortMessage();
          }
        }
      }
    }
  }

  // ── Lifecycle ─────────────────────────────────────────────────

  private async initialize(params: InitializeParams): Promise<{
    sessionId: string;
    currentWorkdir: string;
    sessionCwd: string;
    repoRoot?: string;
    worktree?: {
      path: string;
      branch?: string;
      repoRoot: string;
      hookBased: boolean;
    };
    permissionMode: PermissionMode;
    latestTotalTokens: number;
  }> {
    // Re-attach (daemon mode): if the target session is already live in this
    // process, reuse it instead of creating a second agent writing to the same
    // transcript. The live agent keeps running across client detach/attach.
    if (params.restoreSessionId) {
      const live = this.sessions.get(params.restoreSessionId);
      if (live) {
        return this.initializeReply(
          live.agent,
          live.createdWorkdir,
          deriveWorktreeInfo(live.createdWorkdir),
          live.createdWorktreeBranch,
        );
      }
    }

    const ctx: SessionContext = {};
    const callbacks = this.createCallbacks(ctx);

    const entrypoint = normalizeEntrypoint(params.entrypoint);
    if (params.entrypoint !== undefined && entrypoint === undefined) {
      // A host that ships a value this version does not know (an older client,
      // a hand-written frame) is treated as if it had declared nothing: an
      // unrecognised value must not mint a series of its own.
      logger?.warn(
        `Unknown entrypoint: ${String(params.entrypoint)}, ignoring`,
      );
    }

    const options: AgentOptions = {
      callbacks,
      logger,
      // Only a restore can name a directory other than the caller's, and the
      // lookup must stay off the fresh-session path: hosts expect
      // `Agent.create` to be under way as soon as `initialize` is entered.
      workdir: params.restoreSessionId
        ? await this.restoreWorkdirFor(params, params.restoreSessionId)
        : params.workdir,
      restoreSessionId: params.restoreSessionId,
      apiKey: params.apiKey,
      baseURL: params.baseURL,
      defaultHeaders: params.defaultHeaders,
      model: params.model,
      fastModel: params.fastModel,
      permissionMode: params.permissionMode,
      tools: params.tools,
      allowedTools: params.allowedTools,
      disallowedTools: params.disallowedTools,
      plugins: params.pluginDirs?.map((path) => ({ type: "local", path })),
      mcpServers: params.mcpServers,
      worktreeName: params.worktreeName,
      isNewWorktree: params.isNewWorktree,
      entrypoint,
      canUseTool: (context: ToolPermissionContext) =>
        this.canUseTool(context, ctx),
    };

    const agent = await Agent.create(options);
    ctx.agent = agent;
    ctx.registeredSessionId = agent.sessionId;

    // Record where the session was created (see SessionEntry.createdWorkdir).
    // A fresh session's initialize workdir IS the creation dir. A from-disk
    // re-attach was already anchored on the session's own directory by
    // `restoreWorkdirFor` when the agent was created just above, so the agent's
    // transcript is the recorded one: the header read here confirms it and
    // supplies the creation branch.
    let createdWorkdir: string;
    let transcriptBranch: string | undefined;
    if (params.restoreSessionId) {
      const header = await readTranscriptHeader(agent.sessionFilePath);
      createdWorkdir = header.workdir ?? agent.currentWorkdir;
      transcriptBranch = header.gitBranch;
    } else {
      createdWorkdir = params.workdir ?? agent.currentWorkdir;
    }

    const worktree = deriveWorktreeInfo(createdWorkdir);
    const createdWorktreeBranch = this.creationBranchOf(worktree, {
      transcriptBranch,
      restored: Boolean(params.restoreSessionId),
    });

    this.sessions.set(agent.sessionId, {
      agent,
      // Keep storedConfig.workdir in sync: updateConfig rebuilds the agent from
      // storedConfig, so the rebuild must stay anchored on the creation dir too.
      storedConfig: { ...params, workdir: createdWorkdir },
      createdWorkdir,
      createdWorktreeBranch,
    });

    return this.initializeReply(
      agent,
      createdWorkdir,
      worktree,
      createdWorktreeBranch,
    );
  }

  /**
   * The directory a session being restored belongs to.
   *
   * `initialize`'s `workdir` is the **client's** directory, not the session's.
   * For a fresh session the two are the same by definition, but a from-disk
   * re-attach (daemon restarted — killed / CLI 升级重启 / reboot — then
   * `status`/`send`/`wait` re-hosts the session) sends whatever cwd the
   * re-attaching client happens to run in. Anchoring the agent there silently
   * drops the session's own directory: a `create --worktree` session keeps the
   * cwd of whoever attached first, its next turn (and its Bash tool) runs in the
   * host repo instead of the worktree, and `destroy --remove-worktree` then
   * resolves the wrong tree.
   *
   * The transcript's `metadata` header records the creation dir and is
   * append-only (a Bash `cd`, an EnterWorktree and a re-host from another cwd
   * all leave it alone), so it wins whenever it is readable **and** the
   * directory still exists. A directory that is gone (worktree deleted by hand,
   * project moved) is reported and the caller's directory is used instead —
   * degenerate, but it is the only anchor left and must not abort the attach.
   */
  private async restoreWorkdirFor(
    params: InitializeParams,
    restoreSessionId: string,
  ): Promise<string | undefined> {
    const callerWorkdir = params.workdir ?? process.cwd();
    const recorded = await readSessionWorkdir(restoreSessionId, callerWorkdir);
    if (!recorded || recorded === callerWorkdir) {
      return params.workdir;
    }
    if (!(await isDirectory(recorded))) {
      logger?.warn(
        `Session ${restoreSessionId} was created in ${recorded}, which no longer exists; restoring it in ${callerWorkdir} instead`,
      );
      return params.workdir;
    }
    return recorded;
  }

  /**
   * The branch the session's worktree was created on — recorded once, at
   * initialize (see `SessionEntry.createdWorktreeBranch`).
   *
   * Only a session created inside a linked git worktree has one: a session in
   * the main working tree returns undefined, and so does a WorktreeCreate
   * hook-managed worktree (its branches are not git's).
   *
   * Records, best first:
   *
   * 1. the transcript header's `gitBranch` — the creation-time record a
   *    re-attached session recovers after a daemon restart;
   * 2. the path layout `<repoRoot>/.wave/worktrees/<name>`
   *    (`worktreeCreationBranch`) — the same answer, from the one thing that
   *    always survives;
   * 3. the worktree's HEAD — fresh sessions only, where nothing has had the
   *    chance to check anything else out yet. Never for a re-attach: by then
   *    HEAD may be a branch the user checked out, and that is the branch
   *    removal must leave alone.
   */
  private creationBranchOf(
    worktree: DerivedWorktree | undefined,
    options: { transcriptBranch?: string; restored: boolean },
  ): string | undefined {
    if (!worktree || worktree.hookBased) return undefined;
    return (
      options.transcriptBranch ||
      worktreeCreationBranch(worktree) ||
      (options.restored ? undefined : worktree.branch || undefined)
    );
  }

  /**
   * The `initialize` reply.
   *
   * The current cwd and the session root travel as two separate facts on
   * purpose. A re-attached session may have bash-`cd`'d away from where it was
   * created, so `agent.currentWorkdir` answers "where is it now" while
   * `createdWorkdir` answers "which project does this conversation belong to".
   * Hosts key durable things (sidebar grouping, project-scoped config, `@file`
   * scope) off the latter — the desktop used to derive both from one
   * `workingDirectory` field and moved a resumed conversation into a
   * subdirectory group.
   *
   * `repoRoot` closes the worktree case: a session created inside a linked git
   * worktree belongs to the repo it was forked from. It is derived the same way
   * `listDaemonSessions` derives each row's `worktree`, i.e. from the
   * filesystem, without shelling out to git.
   */
  private initializeReply(
    agent: Agent,
    sessionCwd: string,
    // Derived once by the caller: this reply and the creation-branch snapshot
    // both need it, and it reads config files.
    worktree = deriveWorktreeInfo(sessionCwd),
    /** Branch the worktree was created on — what removal may delete. */
    createdBranch?: string,
  ): {
    sessionId: string;
    currentWorkdir: string;
    sessionCwd: string;
    workspaceRoot: string;
    repoRoot?: string;
    worktree?: {
      path: string;
      branch?: string;
      repoRoot: string;
      hookBased: boolean;
    };
    permissionMode: PermissionMode;
    latestTotalTokens: number;
  } {
    return {
      sessionId: agent.sessionId,
      currentWorkdir: agent.currentWorkdir,
      sessionCwd,
      // Which working tree the session works in right now — differs from
      // `sessionCwd` only after a mid-session EnterWorktree, and hosts use it
      // for the surfaces that follow the user's workspace (diff panel, file
      // tree, `@` search).
      workspaceRoot: agent.workspaceRoot,
      ...(worktree ? { repoRoot: worktree.repoRoot } : {}),
      // The full record, not just the root: a host with no creation record of
      // its own (a `/resume` pick off disk) has nothing else to remove the
      // checkout and its branch with when the user deletes that session.
      ...(worktree
        ? {
            worktree: {
              path: worktree.path,
              ...(createdBranch ? { branch: createdBranch } : {}),
              repoRoot: worktree.repoRoot,
              hookBased: worktree.hookBased,
            },
          }
        : {}),
      permissionMode: agent.getPermissionMode(),
      latestTotalTokens: agent.latestTotalTokens,
    };
  }

  /**
   * Destroy one hosted session (idempotent: an unknown id is a no-op).
   *
   * `params.removeWorktree` (optional, default false) additionally removes the
   * git worktree the session was **created** in — the intent the remote page
   * sends when the user confirms 「删除会话与工作树」. Two rules make it safe to
   * offer over the remote channel, where the caller must never be able to name a
   * path:
   *
   * 1. The worktree is resolved here, from `entry.createdWorkdir` — the same
   *    anchor `wave daemon destroy --remove-worktree` resolves from (and for the
   *    same reason: an in-session `cd` must not move the target). Nothing in the
   *    request is trusted as a path, which is why the raw `removeWorktree`
   *    method stays off the remote whitelist.
   * 2. It runs **after** `agent.destroy()` resolves. The agent's cwd is the
   *    worktree path and destroy flushes the session file (resolving that path
   *    via realpath); deleting the directory first makes the save fail ENOENT
   *    and drops the trailing messages — the desktop host carries the identical
   *    ordering note in `handleDeleteSession`.
   *
   * "Cannot resolve a worktree" is never a reason to fail the delete: the
   * session is still destroyed and the reply says `worktreeRemoved: false`. That
   * covers a plain (non-worktree) session, a worktree that is already gone, and
   * a removal that threw — the caller only ever needs to know whether the
   * directory is gone.
   *
   * **The worktree removal is not awaited** (2026-11-04). The reply goes out
   * once the registry entry is gone and `agent.destroy()` has settled; removing
   * the directory then runs in the background and the reply says
   * `worktreeRemoval: "pending"`. Reason: the remote page times every request
   * out at 20s (`REQUEST_TIMEOUT_MS` in `remote/shim.js`), while deleting a
   * worktree that contains `node_modules` on Windows is a **minute-scale**
   * operation — `git worktree remove` cannot delete pnpm's junctions (it exits
   * 0 and leaves the directory), so it falls back to a recursive `fs.rmSync`.
   * Awaiting that made every phone-side delete report a timeout even though the
   * session was already gone. The desktop host has always worked this way
   * (`handleDeleteSession` fire-and-forgets both steps and refreshes the UI
   * immediately). The ordering above still holds: the background removal hangs
   * off `agent.destroy()`'s promise, it is not concurrent with it.
   *
   * The return shape grew from `null` to `{worktreeRemoved}` to
   * `{worktreeRemoved, worktreeRemoval}`; callers that pass no params (the
   * CLI's own `wave daemon destroy`) read nothing and are unaffected. The CLI's
   * `--remove-worktree` keeps its own client-side path (getSessionInfo +
   * removeWorktree + destroy) — deliberately unchanged.
   */
  private async destroy(
    sessionId?: string,
    params?: { removeWorktree?: boolean },
  ): Promise<{
    worktreeRemoved: boolean;
    worktreeRemoval: "none" | "pending";
  }> {
    let createdWorkdir: string | undefined;
    let createdWorktreeBranch: string | undefined;
    // Was the session still in the registry at all? One of the answers the
    // accounting line at the bottom has to tell apart from "not a worktree".
    const entryFound = sessionId ? this.sessions.has(sessionId) : false;
    if (sessionId) {
      const entry = this.sessions.get(sessionId);
      if (entry) {
        if (entry.transitioning) {
          // A rebuild owns this entry (updateConfig): destroying it here would
          // race the rebuild, which would then re-register a replacement for a
          // session the caller just destroyed. Refuse loudly instead — the
          // caller can retry once the reload settles.
          throw new RpcError(
            PROTOCOL_INTERNAL_ERROR,
            `Session ${sessionId} is being reconfigured (config reload in progress), retry shortly`,
          );
        }
        // Drop the registry entry BEFORE awaiting the teardown. Agent.destroy()
        // aborts the in-flight turn, which pushes `loadingChange:false` — the
        // exact notification a finished turn pushes — and the teardown itself is
        // not instant (transcript save, subagent/mcp cleanup, auto-memory drain).
        // A client blocked in `wait` that is woken by that push re-reads the
        // registry for the verdict: with the entry still listed (isLoading now
        // false) it settles as exit 0 on an intermediate snapshot — a false
        // "finished" for a session that is being removed. With the entry gone the
        // existence check wins and it reports "no longer exists" (exit 1).
        // Removed first also means a throwing teardown cannot leave a
        // half-destroyed agent listed (destroyAll() below clears the map first
        // for the same reason).
        this.sessions.delete(sessionId);
        createdWorkdir = entry.createdWorkdir;
        createdWorktreeBranch = entry.createdWorktreeBranch;
        await entry.agent.destroy();
      }
    }

    // fs-only and cheap (no git): deciding "is there a worktree at all" before
    // the reply is what keeps `none` honest for plain sessions instead of
    // reporting a removal that was never going to happen. Resolved once, outside
    // the branch, so the accounting line below names the same answer.
    const removalRequested = params?.removeWorktree === true;
    const worktreeToRemove = createdWorkdir
      ? deriveWorktreeInfo(createdWorkdir)
      : undefined;
    let worktreeRemoval: "none" | "pending" = "none";
    if (removalRequested && worktreeToRemove && createdWorkdir) {
      // Backgrounded, not awaited: see the note above. The `.then` is the
      // ordering guarantee — `removeSessionWorktree` starts only once
      // `agent.destroy()` (awaited above) settled.
      worktreeRemoval = "pending";
      void this.removeSessionWorktree(createdWorkdir, createdWorktreeBranch)
        .then((removed) => {
          if (!removed) {
            logger.warn(
              `destroy: session ${sessionId ?? "(none)"} deleted, but its ` +
                `worktree at ${createdWorkdir} survived removal`,
            );
          }
        })
        .catch((e: unknown) => {
          logger.warn(
            `destroy: background worktree removal failed for ` +
              `${createdWorkdir}: ${(e as Error).message}`,
          );
        });
    }
    // Accounting line for every destroy, never skipped. On disk, "nobody asked
    // for the worktree to be removed" and "the removal ran and succeeded" leave
    // the same trace: the three diagnostics added in #3280 only exist once a
    // removal has started, so a session deleted from the remote page (or the
    // desktop) with its worktree quietly left behind looks exactly like a clean
    // success. Naming the caller's intent, whether the session was still in the
    // registry and whether the directory even is a linked worktree turns
    // 「删了会话却没清工作树」 into a rate instead of a guess.
    let removalSkipped: string | undefined;
    if (!removalRequested) removalSkipped = "not-requested";
    else if (!sessionId) removalSkipped = "no-session-id";
    else if (!entryFound) removalSkipped = "unknown-session";
    else if (!createdWorkdir) removalSkipped = "no-session-workdir";
    else if (!worktreeToRemove) removalSkipped = "not-a-worktree";
    logger.info(
      `destroy: session ${sessionId ?? "(none)"} removeWorktree=${removalRequested} ` +
        `entryFound=${entryFound} createdWorkdir=${createdWorkdir ?? "(none)"} ` +
        `isWorktree=${Boolean(worktreeToRemove)} removal=${worktreeRemoval}` +
        (removalSkipped ? ` skipped=${removalSkipped}` : ""),
    );
    // Pending means "the directory may still be there when this reply lands, and
    // that is not a failure" — the caller must not read it as "removal failed".
    return { worktreeRemoved: false, worktreeRemoval };
  }

  /**
   * Remove the linked worktree a session was created in. Returns whether the
   * directory is actually gone (not whether we asked): `removeWorktree` is
   * best-effort and leaves the directory behind when git and the fs fallback
   * both fail, and for a hook-based worktree with no WorktreeRemove hook it
   * deliberately leaves it in place. Never throws — the caller has already
   * deleted the session.
   *
   * `createdBranch` is the branch the worktree was created on, snapshotted by
   * the caller. It is **not** `worktree.branch`: that field is the worktree's
   * current HEAD, which an in-session `git checkout` moves to a branch the user
   * owns. Falls back to the path layout (`worktreeCreationBranch`) — a
   * candidate only, `removeWorktree` confirms it against git — and to deleting
   * no branch at all when neither can name one.
   */
  private async removeSessionWorktree(
    sessionDir: string,
    createdBranch?: string,
  ): Promise<boolean> {
    const worktree = deriveWorktreeInfo(sessionDir);
    if (!worktree) return false;
    const branch = createdBranch || worktreeCreationBranch(worktree) || "";
    if (!branch) {
      logger.warn(
        `removeSessionWorktree: cannot tell which branch ${worktree.path} was ` +
          `created on — keeping every branch instead of deleting the one it ` +
          `has checked out (${worktree.branch || "detached"})`,
      );
    }
    try {
      await removeWorktree({
        name: "",
        path: worktree.path,
        branch,
        repoRoot: worktree.repoRoot,
        hasUncommittedChanges: false,
        hasNewCommits: false,
        isNew: false,
        hookBased: worktree.hookBased,
      });
    } catch (e) {
      logger.warn(
        `removeSessionWorktree: failed to remove ${worktree.path}: ${(e as Error).message}`,
      );
      return false;
    }
    return !existsSync(worktree.path);
  }

  /**
   * What deleting a session's worktree would throw away (uncommitted files and
   * commits not on the base branch) — the counts the delete confirmation names
   * on the remote page.
   *
   * Session-scoped on purpose: the path comes from the session's own
   * `createdWorkdir`, never from the caller. The remote channel carries this
   * instead of the path-taking `getWorktreeChanges`, for the same reason it
   * carries `destroy {removeWorktree}` instead of `removeWorktree` — a phone may
   * only name a session it was given, not an arbitrary directory on the machine.
   *
   * `null` means "could not inspect" (not a worktree, already deleted, git
   * failed), which the page renders as the generic warning rather than as
   * "clean".
   */
  private async getSessionWorktreeChanges(
    sessionId?: string,
  ): Promise<{ files: number; commits: number } | null> {
    const entry = this.requireSessionForRead(sessionId);
    const worktree = deriveWorktreeInfo(entry.createdWorkdir);
    if (!worktree) return null;
    return getWorktreeChanges(worktree.path);
  }

  /**
   * Destroy every hosted session agent. Each Agent.destroy() saves its
   * transcript, drains in-flight auto-memory extraction, and cleans up
   * background tasks/subagents. Best-effort: one failing destroy must not
   * block the rest of the shutdown.
   */
  public async destroyAll(): Promise<void> {
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(
      entries.map((entry) => entry.agent.destroy().catch(() => {})),
    );
  }

  private async restoreSession(
    restoreId: string,
    sessionId?: string,
  ): Promise<null> {
    const entry = this.requireSessionForRead(sessionId);
    // Re-attach to a live session: the SDK restore would no-op (target is
    // already current). Re-send the state the freshly attached client missed —
    // its router registered only after initialize returned.
    //
    // `messagesChange` carries **no payload here, only the fact that the list
    // changed**. Nobody ever read a full snapshot from it: the remote relay
    // needs the emission to produce the phone's signal and then the phone pulls
    // `getMessages({ since })` itself, while every IDE host ignores the method
    // and calls `getMessages` after restore. So building one — a multi-MB list
    // on a long session, serialized on a hot re-attach path — was pure cost, and
    // this is why the bridge sends the signal shape instead.
    //
    // This is also the ONLY place the bridge emits `messagesChange`, and only on
    // this re-attach branch — never as the message stream progresses.
    if (entry.agent.sessionId === restoreId) {
      this.emit(
        "messagesChange",
        remoteWire.messagesChangeSignal(),
        entry.agent.sessionId,
      );
      // The re-attached client also missed the loading state that settled
      // before its router registered — replay it or the client's
      // isStreaming/running indicator stays false while the live session
      // keeps generating.
      this.emit(
        "loadingChange",
        {
          loading: entry.agent.isLoading,
          latestTotalTokens: entry.agent.latestTotalTokens,
        },
        entry.agent.sessionId,
      );
      // Same story for the context-usage indicator: the SDK's restore-time
      // onLatestTotalTokensChange fired inside initialize — before this
      // client's router registered — so replay the current usage or the
      // webview keeps the previous session's (or no) percentage until the
      // next turn pushes a fresh value (spec desktop-app 上下文用量指示器
      // 场景 6: 恢复即显示该会话上次用量).
      this.emitContextUsage(entry.agent);
      return null;
    }
    // The replay branch above is safe during an `updateConfig` transition (it
    // only re-pushes the outgoing agent's own state, which is this session's
    // transcript). A REAL restore is not: it would load another conversation
    // into the agent that is about to be destroyed and replaced, so the call
    // would be silently thrown away together with the outgoing agent. Refuse it
    // with the same retryable error the mutating RPCs use.
    if (entry.transitioning) {
      throw new RpcError(
        PROTOCOL_INTERNAL_ERROR,
        `Session ${sessionId} is being reconfigured (config reload in progress), retry shortly`,
      );
    }
    await entry.agent.restoreSession(restoreId);
    // A real restore must also re-emit the usage unconditionally: the SDK
    // only fires onLatestTotalTokensChange on a VALUE CHANGE, so restoring a
    // conversation whose persisted total equals the agent's current one
    // suppresses the change-push and the webview — which cleared the previous
    // session's number on the switch — keeps a blank ring until the next turn
    // (the change-push, when it does fire inside restoreSession, already
    // delivered the same value; re-emitting is idempotent).
    this.emitContextUsage(entry.agent);
    return null;
  }

  /**
   * Push the session's current context-usage percentage to the client. Shared
   * by every restore path so a conversation the client just switched to always
   * shows its usage right away instead of waiting for the next token change
   * (spec desktop-app 上下文用量指示器 场景 6). A zero total means no real
   * usage to report; the host keeps the empty ring until the first push.
   */
  private emitContextUsage(agent: Agent): void {
    const tokens = agent.latestTotalTokens;
    const max = agent.getContextWindow();
    if (tokens > 0 && max > 0) {
      this.emit(
        "contextUsage",
        remoteWire.contextUsage(tokens, max),
        agent.sessionId,
      );
    }
  }

  /**
   * Current context-usage percentage of a session, or undefined when there is
   * nothing to report yet (no tokens) or the model exposes no limit. Shared by
   * the change-driven push and the getMessages response, so a host whose
   * webview was re-created long after the last token change can still restore
   * the ring without a per-host cache.
   */
  private contextUsagePercentOf(agent: Agent): number | undefined {
    const tokens = agent.latestTotalTokens;
    const max = agent.getContextWindow();
    if (tokens > 0 && max > 0) {
      return ringPercentOf(tokens, max);
    }
    return undefined;
  }

  private async listSessions(
    workdir?: string,
    sessionId?: string,
  ): Promise<{ sessions: SessionMetadata[] }> {
    const sessions = await listSessions(
      workdir || this.getSessionWorkdir(sessionId) || process.cwd(),
    );
    return { sessions };
  }

  /**
   * All main sessions across every project directory of this host, newest
   * first (deduplicated by session id). Each entry carries the session's real
   * `workdir`, which is what a caller needs to resume it.
   */
  private async listAllSessions(): Promise<{ sessions: SessionMetadata[] }> {
    const sessions = await listAllSessions();
    return { sessions };
  }

  /**
   * Set a session's user-visible title. Works for any session on this host —
   * the target does not need to be the bound one, or even live.
   */
  private async renameSession(
    sessionId: string,
    workdir: string,
    title: string,
  ): Promise<void> {
    // A session this host is running keeps the title in memory and writes it
    // back at its next flush point (exit, compaction, resume, rewind), so a
    // file-only write here would be clobbered by the stale in-memory value.
    // Route through the agent; fall back to the file for sessions that are not
    // bound to this host's process.
    const bound = this.sessions.get(sessionId)?.agent;
    if (bound) {
      await bound.renameSession(title);
      return;
    }
    await setSessionCustomTitle(sessionId, workdir, title);
  }

  /**
   * 「换文件夹继续」: move a session's transcript into a new directory and
   * re-anchor the session there (spec desktop/desktop-sessions.md
   * 「会话目录缺失后的恢复（换文件夹继续）」).
   *
   * Why the file really has to move: the transcript's path is derived from the
   * workdir (`<sessionDir>/<encodeWorkdir(workdir)>/<id>.jsonl`), so leaving it
   * behind while only rewriting an index would make the session unloadable —
   * and its metadata header (whose `workdir` the SDK rewrites) is what
   * `restoreWorkdirFor` reads on every later re-attach.
   *
   * Three refusals come back as a **successful reply carrying
   * `{ok:false, reason}`**, not as a thrown error: "that folder is gone" /
   * "there is no transcript" / "this process is still running it" are expected
   * states the host renders as a message. A throw still means the move itself
   * failed (the SDK rolls any partial state back before throwing), which is a
   * different thing to report.
   */
  private async relocateSessionTranscript(
    sessionId: string,
    fromWorkdir: string,
    toWorkdir: string,
  ): Promise<RelocateSessionResult | RelocateSessionRefusal> {
    // `~` is expanded the way the directory pickers' RPC does it, and the SDK is
    // handed the resolved, expanded path: what gets encoded into the project
    // directory has to be the path we just checked, or the transcript would land
    // under a literal `~` project dir.
    const target = resolve(
      toWorkdir === "~" || toWorkdir.startsWith("~/")
        ? join(homedir(), toWorkdir.slice(1))
        : toWorkdir,
    );
    if (!(await isDirectory(target))) {
      return { ok: false, reason: "target_missing" };
    }
    // Defensive, not the normal path: the desktop destroys the session before
    // calling this. A live agent keeps appending to the OLD path (its transcript
    // path is fixed at creation), so moving the file underneath it would split
    // one conversation into two files — the moved copy plus everything the
    // agent writes from now on, which no reload would ever join back up.
    // `sessions` is keyed by the session id the agent currently reports
    // (re-keyed on `onSessionIdChange`), so a hit is exactly "this process holds
    // this session" — including an entry mid-`updateConfig` rebuild, which will
    // recreate the agent at the same old anchor.
    if (this.sessions.has(sessionId)) {
      return { ok: false, reason: "busy" };
    }
    const result = await relocateSessionTranscript(
      sessionId,
      fromWorkdir,
      target,
    );
    // `from` is the discriminator, not the two counters: a from/to pair that
    // encodes to the same project directory is rewritten in place and also
    // reports relocated:false / copiedFiles:0, but it does know its source.
    // Only "no transcript anywhere" leaves `from` undefined — that lookup is the
    // SDK's (fromWorkdir's project dir, then every project dir on this host) and
    // is deliberately not re-implemented here.
    if (!result.relocated && result.copiedFiles === 0 && !result.from) {
      return { ok: false, reason: "not_found" };
    }
    return result;
  }

  // ── Git / worktree ────────────────────────────────────────────

  /**
   * List the subdirectories of a directory on the machine this CLI runs on —
   * host-agnostic like `listGitBranches`: whichever wave process receives the
   * request lists its own filesystem. Serves the new-session directory pickers
   * (the desktop's remote host browser and the Web page now share this one
   * implementation; the desktop's ssh shell one-liner retires into it).
   *
   * `~` / `~/…` expand against the service process user's home. `resolvedPath`
   * is the realpath so the picker shows where the user actually is (symlinked
   * parents normalized). Symlinked subdirectories are NOT listed — the shell
   * `find -type d` this replaces didn't list them either, and the two paths
   * must stay interchangeable. A missing or unreadable directory is an explicit
   * error, never an empty list (an empty list would read as "no subdirs" and
   * strand the user on a path they can't leave).
   */
  private listDirectories(dir?: string): {
    resolvedPath: string;
    dirs: string[];
  } {
    if (!dir) {
      throw new RpcError(PROTOCOL_INTERNAL_ERROR, "dir is required");
    }
    const expanded =
      dir === "~" || dir.startsWith("~/") ? join(homedir(), dir.slice(1)) : dir;
    let resolvedPath: string;
    try {
      resolvedPath = realpathSync(expanded);
    } catch {
      throw new RpcError(PROTOCOL_INTERNAL_ERROR, `目录不存在或不可读：${dir}`);
    }
    let dirs: string[];
    try {
      dirs = readdirSync(resolvedPath, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
    } catch {
      // realpath succeeded (the path exists) but reading it didn't — same
      // verdict as missing: the picker cannot descend into either.
      throw new RpcError(PROTOCOL_INTERNAL_ERROR, `目录不存在或不可读：${dir}`);
    }
    return { resolvedPath, dirs };
  }

  /**
   * One level of the file panel's directory tree (spec
   * desktop-file-panel.md「文件面板工作区目录树」scenario 3): direct children
   * only. Expansion is lazy per level, so this never walks a subtree.
   *
   * Serves **both** hosts: the desktop reaches this bridge through the local
   * stdio client and, for a remote session, through the remote daemon tunnel.
   * So the tree needs no ssh code of its own, and local vs remote cannot drift
   * on ordering, filtering or the entry cap. It also keeps the tree on the same
   * machine view as `searchFiles`, which the panel's filter box uses.
   *
   * Ordering, the junk deny-list and the cap live here rather than in the
   * webview: "dirs first, then files, each by name" is one rule with one owner.
   * The deny-list is a list of *known junk*, not "hide dotfiles" — `.github/`
   * and `.env` are real project content the user browses for.
   *
   * `total` counts post-filter entries, so `total > entries.length` is exactly
   * the 「还有 N 项未显示」 row the webview renders. A directory of 50k files
   * would otherwise be shipped whole on every expansion.
   */
  private listDirectoryEntries(dir?: string): {
    resolvedPath: string;
    entries: Array<{ name: string; type: "dir" | "file" }>;
    total: number;
  } {
    if (!dir) {
      throw new RpcError(PROTOCOL_INTERNAL_ERROR, "dir is required");
    }
    const expanded =
      dir === "~" || dir.startsWith("~/") ? join(homedir(), dir.slice(1)) : dir;
    let resolvedPath: string;
    let dirents: Dirent[];
    try {
      resolvedPath = realpathSync(expanded);
      dirents = readdirSync(resolvedPath, { withFileTypes: true });
    } catch {
      // Missing and unreadable get the same verdict: the tree cannot descend
      // into either, and an empty list would read as 「空目录」.
      throw new RpcError(PROTOCOL_INTERNAL_ERROR, `目录不存在或不可读：${dir}`);
    }
    const entries = dirents
      .filter((e) => !DIR_ENTRY_JUNK.has(e.name))
      .map((e) => ({ name: e.name, type: direntType(resolvedPath, e) }))
      .filter(
        (e): e is { name: string; type: "dir" | "file" } => e.type !== null,
      )
      .sort(
        (a, b) =>
          // Directories first, then files — the tree's fixed order.
          (a.type === b.type ? 0 : a.type === "dir" ? -1 : 1) ||
          a.name.localeCompare(b.name),
      );
    return {
      resolvedPath,
      entries: entries.slice(0, DIR_ENTRY_MAX_PER_LEVEL),
      total: entries.length,
    };
  }

  private async listGitBranches(workdir?: string): Promise<{
    branches: string[];
    current: string | null;
    /**
     * Present only when the answer is "git itself is missing" rather than "this
     * directory is not a repository". The desktop new-session page keeps its
     * branch/worktree row on screen (disabled) in that case and says why
     * (spec desktop/desktop-sessions.md 场景 4), so the two answers must not be
     * folded into the same `null` reply.
     */
    reason?: "git-unavailable";
    /**
     * This process's OS, sent with `reason` so the webview can name the right
     * install step: the window drawing that row is not necessarily on the
     * machine that just failed to start git (SSH / WSL panes, VS Code Remote).
     */
    platform?: string;
  }> {
    if (!workdir) {
      throw new RpcError(PROTOCOL_INTERNAL_ERROR, "workdir is required");
    }
    // `windowsHide` is forced by `execFileAsyncHidden`; `stdio[0] = "ignore"`
    // stays here because it is this call site's choice (no one writes stdin).
    //
    // Async on purpose — same rule as `utils/workspaceDiff.ts`: never
    // execFileSync in this process. It is the shared `wave --stdio` server for
    // every session on this host, so one synchronous `git` holds the event loop
    // and every RPC behind it. Measured here: the query itself 363ms, and a
    // `getMessages` issued alongside it went from ~10ms to ~400ms — a rail card
    // asking for the branch must not delay the transcript (desktop-session-rail
    // loads after the first screen, not in front of it).
    const gitOpts = {
      cwd: workdir,
      encoding: "utf8" as const,
      stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
    };
    let branchesRaw: string;
    try {
      branchesRaw = (
        await execFileAsyncHidden(
          "git",
          ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
          gitOpts,
        )
      ).stdout.trim();
    } catch (error) {
      // "git is not installed" is an environment problem the user can fix, so it
      // gets the shared install sentence instead of a protocol error (the
      // wording comes from `utils/gitInstallHint.ts`, applied by
      // `execFileAsyncHidden`). Replying instead of throwing lets the controls
      // stay visible-but-disabled with a reason; a plain non-repo directory
      // still throws, which is what hides them (spec 场景 4).
      if (isGitMissingError(error)) {
        return {
          branches: [],
          current: null,
          reason: "git-unavailable",
          platform: process.platform,
        };
      }
      throw new RpcError(
        PROTOCOL_INTERNAL_ERROR,
        `Not a git repository (or git unavailable): ${workdir}`,
      );
    }
    const branches = branchesRaw
      ? branchesRaw
          .split("\n")
          .map((b) => b.trim())
          .filter(Boolean)
      : [];
    let current: string | null = null;
    try {
      const head = (
        await execFileAsyncHidden(
          "git",
          ["rev-parse", "--abbrev-ref", "HEAD"],
          gitOpts,
        )
      ).stdout.trim();
      // Detached HEAD prints "HEAD" — treat as no current branch.
      current = head && head !== "HEAD" ? head : null;
    } catch {
      current = null;
    }
    return { branches, current };
  }

  /**
   * Read-only workspace diff for the desktop diff panel. Runs wherever this
   * CLI runs, so a remote session answers it inside the remote daemon instead
   * of the desktop shelling out over ssh per git command.
   *
   * `scope` selects the viewing range: omitted / "all" = the fork-point base,
   * "uncommitted" = `HEAD` (the panel's "未提交改动"). A `commit` outranks it.
   */
  private getWorkspaceDiff(workdir?: string, commit?: string, scope?: string) {
    if (!workdir) {
      throw new RpcError(PROTOCOL_INTERNAL_ERROR, "workdir is required");
    }
    return getWorkspaceDiff(workdir, {
      ...(commit ? { commit } : {}),
      ...(scope === "uncommitted" ? { uncommitted: true } : {}),
    });
  }

  /**
   * One inline (ghost-text) completion for the editor plugins.
   *
   * Session-scoped on purpose: the completion model and the gateway credentials
   * are resolved inside that session (the CLI owns the model configuration —
   * the plugin never holds a second source of truth). Read-only, so it keeps
   * working while `updateConfig` is rebuilding the session.
   */
  private async getCompletion(
    params: {
      prefix?: string;
      suffix?: string;
      language?: string;
      filePath?: string;
      snippets?: CompletionSnippet[];
    },
    sessionId?: string,
  ): Promise<{ text: string; model: string }> {
    const entry = this.requireSessionForRead(sessionId);
    const key = sessionId as string;

    // Supersede the session's previous request: its answer would land at a
    // cursor position that no longer exists. A next-edit suggestion in flight is
    // dropped too — both rewrite the same buffer (spec ui/next-edit-suggestion.md).
    this.inFlightCompletions.get(key)?.abort();
    this.inFlightNextEdits.get(key)?.abort();
    const controller = new AbortController();
    this.inFlightCompletions.set(key, controller);

    try {
      return await entry.agent.getCompletion({
        prefix: params.prefix ?? "",
        suffix: params.suffix ?? "",
        ...(params.language ? { language: params.language } : {}),
        ...(params.filePath ? { filePath: params.filePath } : {}),
        // `undefined` (host cannot collect snippets) and `[]` (tried, found
        // nothing) stay distinguishable here and both mean "no snippets" to
        // the model; only an absent field is left out of the call.
        ...(params.snippets ? { snippets: params.snippets } : {}),
        abortSignal: controller.signal,
      });
    } finally {
      // Only clear our own slot — a newer request may already own it.
      if (this.inFlightCompletions.get(key) === controller) {
        this.inFlightCompletions.delete(key);
      }
    }
  }

  /**
   * One next-edit suggestion for the editor plugins (spec
   * ui/next-edit-suggestion.md).
   *
   * Session-scoped for the same reason as completion: the model, the switch and
   * the credentials all live in that session. Read-only, so a suggestion still
   * resolves while `updateConfig` rebuilds the session.
   */
  private async getNextEdit(
    params: {
      edits?: NextEditHistoryEntry[];
      region?: NextEditRegion;
      excerpt?: NextEditExcerpt;
      language?: string;
      filePath?: string;
    },
    sessionId?: string,
  ): Promise<{ suggestion: NextEditSuggestion | null; model: string }> {
    const entry = this.requireSessionForRead(sessionId);
    const key = sessionId as string;

    // A region and its excerpt are the whole basis of the answer; without them
    // there is nothing to predict into, so this is a no-op rather than an error.
    if (!params.region || !params.excerpt) {
      return { suggestion: null, model: "" };
    }

    // Same exclusion as the completion path, from this side.
    this.inFlightNextEdits.get(key)?.abort();
    this.inFlightCompletions.get(key)?.abort();
    const controller = new AbortController();
    this.inFlightNextEdits.set(key, controller);

    try {
      return await entry.agent.getNextEdit({
        edits: params.edits ?? [],
        region: params.region,
        excerpt: params.excerpt,
        ...(params.language ? { language: params.language } : {}),
        ...(params.filePath ? { filePath: params.filePath } : {}),
        abortSignal: controller.signal,
      });
    } finally {
      if (this.inFlightNextEdits.get(key) === controller) {
        this.inFlightNextEdits.delete(key);
      }
    }
  }

  private async createWorktreeSession(params: {
    workdir: string;
    baseBranch?: string;
    name?: string;
  }): Promise<{
    name: string;
    path: string;
    branch: string;
    repoRoot: string;
    baseBranch: string;
    isNew: boolean;
    hookBased: boolean;
  }> {
    if (!params.workdir) {
      throw new RpcError(PROTOCOL_INTERNAL_ERROR, "workdir is required");
    }
    const name = params.name?.trim() || generateRandomName();
    try {
      const session = await createWorktree(name, params.workdir, {
        baseBranch: params.baseBranch,
      });
      return {
        name: session.name,
        path: session.path,
        branch: session.branch,
        repoRoot: session.repoRoot,
        baseBranch: params.baseBranch ?? getDefaultRemoteBranch(params.workdir),
        isNew: session.isNew,
        hookBased: session.hookBased ?? false,
      };
    } catch (e) {
      throw new RpcError(PROTOCOL_INTERNAL_ERROR, (e as Error).message);
    }
  }

  /**
   * What a worktree deletion would throw away (uncommitted files and commits
   * not on the base branch), so the caller can warn before deleting. Returns
   * null when the worktree cannot be inspected.
   */
  private async getWorktreeChanges(params: {
    path?: string;
    baseBranch?: string;
  }): Promise<{ files: number; commits: number } | null> {
    if (!params.path) {
      throw new RpcError(PROTOCOL_INTERNAL_ERROR, "path is required");
    }
    return getWorktreeChanges(params.path, params.baseBranch);
  }

  /**
   * `removed` answers "is the directory gone", not "did we ask": removal is
   * best-effort and leaves the directory (and its branch) behind when git and
   * the fs fallback both fail — the one thing a caller may not do is print a
   * success line for that. Callers that ignore it are unaffected.
   */
  private async removeWorktreeSession(params: {
    path: string;
    branch: string;
    repoRoot: string;
    hookBased?: boolean;
  }): Promise<{ ok: true; removed: boolean }> {
    // Hook-based worktrees are owned by the WorktreeRemove hook; the git-root
    // containment check does not apply to them.
    if (!params.hookBased) {
      // Align with Claude Code v2.1.216+: refuse to remove a worktree whose
      // path is a symlink or resolves outside the repo root. Already-removed
      // (missing) paths pass validation so removal stays idempotent.
      try {
        validateWorktreeRemovalPath(params.path, params.repoRoot);
      } catch (e) {
        throw new RpcError(PROTOCOL_INTERNAL_ERROR, (e as Error).message);
      }
    }

    // removeWorktree is best-effort/idempotent: already-removed worktrees or
    // branches only log, never throw. Hook-based worktrees go through the
    // WorktreeRemove hook inside removeWorktree.
    const removed = await removeWorktree({
      name: "",
      path: params.path,
      branch: params.branch,
      repoRoot: params.repoRoot,
      hasUncommittedChanges: false,
      hasNewCommits: false,
      isNew: false,
      hookBased: params.hookBased,
    });
    return { ok: true, removed };
  }

  private async getSessionInfo(sessionId?: string): Promise<{
    sessionId: string;
    sessionCwd: string;
    worktreeBranch?: string;
    latestTotalTokens: number;
    permissionMode: PermissionMode;
    availableTools: string[];
    tasks: Task[];
    isCompacting: boolean;
    isCommandRunning: boolean;
    queuedMessages: QueuedMessage[];
    backgroundTasks: BackgroundTaskSummary[];
  }> {
    const entry = this.requireSessionForRead(sessionId);
    return {
      sessionId: entry.agent.sessionId,
      // The recorded creation workdir, not the live agent.currentWorkdir:
      // destroy --remove-worktree resolves the session's worktree from this
      // value, and it must not drift when the session cd'd out of the worktree.
      sessionCwd: entry.createdWorkdir,
      // Same reason one level down: the branch to delete is the one the
      // worktree was CREATED on, not the one it has checked out now.
      ...(entry.createdWorktreeBranch
        ? { worktreeBranch: entry.createdWorktreeBranch }
        : {}),
      latestTotalTokens: entry.agent.latestTotalTokens,
      permissionMode: entry.agent.getPermissionMode(),
      availableTools: entry.agent.getAvailableToolNames(),
      // The session-state family the remote page re-reads (spec
      // remote-control「Web 页作为第五种宿主」场景 26): the todo list —
      // file-backed in the SDK, hence the await — plus compaction, command
      // running and the outbound queue, all read off the agent itself so the
      // reply is the current value, never a transition the page may have
      // missed.
      tasks: await entry.agent.getTasks(),
      isCompacting: entry.agent.isCompacting,
      isCommandRunning: entry.agent.isCommandRunning,
      queuedMessages: entry.agent.queuedMessages,
      // Background tasks join the family for the same reason the todo list is
      // here: the phone's `/tasks` dialog opens on whatever the machine holds, and
      // `backgroundTasksChange` only reports *changes* — a task that started
      // before the page attached would otherwise be invisible until it finished.
      backgroundTasks: toBackgroundTaskSummaries(
        entry.agent.getBackgroundTasks(),
      ),
    };
  }

  private async updateConfig(
    params: UpdateConfigParams,
    sessionId?: string,
  ): Promise<{ sessionId: string }> {
    const entry = this.requireSession(sessionId);
    const currentSessionId = entry.agent.sessionId;
    // Merge new config into stored config
    entry.storedConfig = { ...entry.storedConfig, ...params };
    // The entry is NOT removed while the agent is replaced: dropping it would
    // make a `wait` blocked on this session report "no longer exists" (exit 1)
    // for a session that is alive and merely reloading — a false error, the same
    // family as the false idle this whole change is about. Instead the entry is
    // flagged `transitioning` for the whole destroy + recreate, which
    // `listDaemonSessions` reports as `isLoading: true` (so no reader can see the
    // "listed + not busy" combination a waiter would settle on) while
    // state-changing RPCs refuse it (`requireSession`) instead of talking to the
    // outgoing, dying agent. Read-only RPCs keep working off that agent.
    entry.transitioning = true;
    const ctx: SessionContext = {};
    try {
      // Destroy and recreate within the same session slot. The destroy comes
      // first so the outgoing agent stops writing the transcript before the
      // replacement loads it.
      await entry.agent.destroy();

      const callbacks = this.createCallbacks(ctx);
      const options: AgentOptions = {
        callbacks,
        workdir: entry.storedConfig.workdir,
        restoreSessionId: currentSessionId,
        apiKey: entry.storedConfig.apiKey,
        baseURL: entry.storedConfig.baseURL,
        defaultHeaders: entry.storedConfig.defaultHeaders,
        model: entry.storedConfig.model,
        fastModel: entry.storedConfig.fastModel,
        permissionMode: entry.storedConfig.permissionMode,
        tools: entry.storedConfig.tools,
        allowedTools: entry.storedConfig.allowedTools,
        disallowedTools: entry.storedConfig.disallowedTools,
        plugins: entry.storedConfig.pluginDirs?.map((p) => ({
          type: "local",
          path: p,
        })),
        mcpServers: entry.storedConfig.mcpServers,
        // Keep worktree context (permission safety) across recreation, but never
        // re-fire WorktreeCreate — the hook ran at initial creation.
        worktreeName: entry.storedConfig.worktreeName,
        // The declaration outlives the rebuild: an `updateConfig` replaces the
        // agent, not the host that asked for the session.
        entrypoint: normalizeEntrypoint(entry.storedConfig.entrypoint),
        canUseTool: (context: ToolPermissionContext) =>
          this.canUseTool(context, ctx),
      };

      let agent: Agent;
      try {
        agent = await Agent.create(options);
      } catch (createError) {
        // The old agent is already destroyed. If the session file is missing or
        // unrecoverable (fresh session, cleared chat, or a never-persisted empty
        // session), fail soft: recreate WITHOUT restoreSessionId so this session
        // slot keeps working. Without this the client's sessionId still points at
        // the destroyed entry and every later request fails with "Session not
        // found" until the window is reloaded. Non-session errors (bad
        // baseURL/apiKey/config) must surface unchanged.
        if (!options.restoreSessionId || !isSessionRecoveryError(createError)) {
          throw createError;
        }
        logger?.warn(
          `updateConfig: failed to restore session ${currentSessionId}, recreating as a fresh session:`,
          createError,
        );
        agent = await Agent.create({ ...options, restoreSessionId: undefined });
      }
      ctx.agent = agent;
      ctx.registeredSessionId = agent.sessionId;
      entry.agent = agent;
      // A recovery-recreated session gets a NEW id: move the registry key with it.
      // (The entry object is reused, so the flag and the recorded creation workdir
      // survive either way.) Announced with the OLD id as the envelope — same
      // contract as `onSessionIdChange` — so a client blocked on this session can
      // rebind to the new id instead of concluding it disappeared.
      if (agent.sessionId !== currentSessionId) {
        this.emit(
          "sessionIdChange",
          { sessionId: agent.sessionId },
          currentSessionId,
        );
        this.sessions.delete(currentSessionId);
        this.sessions.set(agent.sessionId, entry);
      }
      entry.transitioning = false;
      return { sessionId: agent.sessionId };
    } catch (teardownError) {
      // Nothing usable is left: the outgoing agent is torn down (fully or
      // partially) and no replacement was built. Leaving the entry listed would
      // be a "half-dead" session — reachable through the registry but with no
      // working agent — so it is dropped, exactly like a failing `destroy`: a
      // waiter then reports "no longer exists" (exit 1) instead of hanging or
      // settling. The error surfaces to the caller unchanged.
      this.sessions.delete(currentSessionId);
      throw teardownError;
    }
  }

  private getConfiguredModels(sessionId?: string): {
    models: ConfiguredModel[];
    currentModel: string | undefined;
  } {
    const entry = this.requireSessionForRead(sessionId);
    return {
      models: entry.agent.getConfiguredModels(),
      currentModel: entry.agent.getModelConfig().model,
    };
  }

  private async setModel(model: string, sessionId?: string): Promise<null> {
    const entry = this.requireSession(sessionId);
    await entry.agent.setModel(model);
    // Keep storedConfig in sync: updateConfig recreates the agent from
    // storedConfig, so without this a later config save would revert the
    // model chosen here.
    entry.storedConfig = { ...entry.storedConfig, model };
    return null;
  }

  // ── User preferences ──────────────────────────────────────────

  /**
   * 设置页保存路径：写用户级 `~/.wave/settings.json` 后，**显式重载本进程内
   * 全部会话**的实时配置。
   *
   * 不能只依赖文件监视：会话启动时该文件（乃至 `~/.wave` 目录）通常还不存在，
   * 监视要靠在父目录链存在的前提下补发事件；而这个文件正是被本次保存**创建**
   * 出来的最常见场景（全新安装的第一次保存，spec core/agent-config.md
   * 「设置实时重载」场景 7）。写完即重载使「保存 ⇒ 下一轮生效」与监视是否就绪
   * 无关；监视若也命中，重载是幂等的（并发重载按 `reloadInProgress` 去重）。
   *
   * 空载荷（无差异保存、只回读）不落盘，也不重载。
   *
   * 回包是**生效视图**（同 `getUserSettings`）：设置页在保存后仍须看到「被组织
   * 配置覆盖」的键的生效值与来源，而不是回退成用户文件里的值。
   */
  private async updateUserSettings(
    patch: UserPreferenceSettings,
  ): Promise<UserPreferenceSettingsView> {
    // 串行执行（spec core/agent-config.md「设置页控件的保存时机」场景 9）：
    // `updateUserPreferenceSettings` 是「同步读 → await 异步写」的读-改-写，而 stdio
    // 请求是并发处理的（`jsonRpcConnection` 的 line 回调不 await `handleLine`）。设置页
    // 改成「改一下就写一次」之后，快速连拨两个开关就是两笔并发写：后一笔读到的是前
    // 一笔落盘之前的文件，前一笔的键会被整包覆盖掉。排队即可，代价是一次写盘的时长。
    const write = this.userSettingsWriteQueue.then(async () => {
      await updateUserPreferenceSettings(patch);
      if (!Object.values(patch).every((value) => value === undefined)) {
        await Promise.all(
          [...this.sessions.values()].map((entry) =>
            entry.agent.reloadConfiguration(),
          ),
        );
      }
      return this.userSettingsView();
    });
    // 队列本身不因某一次失败而断掉：错误交给本次调用方（原 promise）回给宿主。
    this.userSettingsWriteQueue = write.catch(() => undefined);
    return write;
  }

  /**
   * 用户偏好的**生效视图**：生效值 + 每键来源层（用户级文件 / Remote 组织下发 /
   * 机器环境变量 / 默认）。设置页据此把「由组织配置管理」的键显示为生效值 +
   * 置灰（spec core/agent-config.md 边界说明「用户偏好的层与来源」）。
   */
  private userSettingsView(): UserPreferenceSettingsView {
    const { values, sources } = readUserPreferenceView();
    return { ...values, preferenceSources: sources };
  }

  /**
   * 远控页要的**持久默认**视图档位：回 `focus` / `verbose` 两档，且回的永远是
   * **生效值**——没写这个键即缺省档 `focus`（与设置页那颗开关同一判据：
   * `isFocusViewMode`，只有显式 `verbose` 才是普通视图）。
   */
  private getViewMode(): "focus" | "verbose" {
    return isFocusViewMode(readUserPreferenceView().values.viewMode)
      ? "focus"
      : "verbose";
  }

  // ── Messages ──────────────────────────────────────────────────

  private async sendMessage(
    params: {
      text: string;
      images?: UserImage[];
      force?: boolean;
    },
    sessionId?: string,
  ): Promise<null> {
    const entry = this.requireSession(sessionId);
    // Save prompt to history (mirrors VSCE chatSession.ts:236-242)
    try {
      await PromptHistoryManager.addEntry(
        params.text,
        entry.agent.sessionId,
        {},
        entry.agent.currentWorkdir,
      );
    } catch {
      // Best-effort; don't block message sending on history save failure
    }
    if (params.force) {
      // "Send now" for one queued item: interrupt the running turn but keep the
      // rest of the queue — the host removes the picked item separately, and
      // everything it did not touch must still be delivered afterwards.
      //
      // `resumeQueue: false` because this call is itself the sender of the next
      // message: resuming the queue inside the abort would start the *next*
      // queued item's turn first and push the picked one to the tail. The abort
      // must be immediately followed by `sendMessage` with nothing awaited in
      // between — the abort resets the loading flag, which is the gate a queued
      // item waits behind (realhost smoke: with a history write between the
      // abort and the send, a `deleteQueuedMessageById` landing in that gap
      // started the remaining message immediately).
      entry.agent.abortMessage({ resumeQueue: false });
    }
    await entry.agent.sendMessage(
      params.text,
      this.persistDataUrlImages(params.images),
    );
    return null;
  }

  /**
   * Webview hosts (desktop/vscode/jetbrains) send pasted images as inline
   * data URLs — there is no local file behind them. Write each to a temp file
   * so the model gets a real path it can reference with tools (aligned with
   * Claude Code's `[Image source: <path>]` metadata), and **keep the data URL
   * as the image's value**: the bytes stay in the message block (and therefore
   * in memory and in the transcript), so any GUI can preview the picture
   * without asking its host for a file (spec ui/image-pasting.md「已发送图片的
   * 标签点开就能看」). Real paths pass through untouched; unparseable data URLs
   * pass through as-is and are skipped by the SDK rather than blocking the
   * message.
   */
  private persistDataUrlImages(images?: UserImage[]): UserImage[] | undefined {
    if (!images || images.length === 0) return images;
    return images.map((img) => {
      if (!img.path.startsWith("data:")) return img;
      const match = /^data:([^;,]+);base64,(.*)$/s.exec(img.path);
      if (!match) return img;
      try {
        const mimeType = match[1];
        const ext = mimeType.split("/")[1]?.replace("jpeg", "jpg") || "png";
        const filePath = join(
          tmpdir(),
          `wave-image-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`,
        );
        writeFileSync(filePath, Buffer.from(match[2], "base64"));
        return { ...img, mimeType, filePath };
      } catch (error) {
        logger.warn("Failed to persist pasted image to temp file:", error);
        return img;
      }
    });
  }

  private async bang(command: string, sessionId?: string): Promise<null> {
    const entry = this.requireSession(sessionId);
    await entry.agent.bang(command);
    return null;
  }

  private async askBtw(
    question: string,
    sessionId?: string,
    history?: BtwHistoryTurn[],
    requestId?: string,
    segmentId?: string,
  ): Promise<string> {
    const entry = this.requireSession(sessionId);
    return entry.agent.askBtw(
      question,
      undefined,
      // Stream partial content to the client so webview hosts can render the
      // answer incrementally (thinking and content travel on separate
      // channels so the panel can drop thinking text once content starts).
      // `requestId` is echoed back so the host can attribute the chunk to the
      // side-chat turn that asked (spec commands/btw-command.md「Webview 端继续
      // 提问」: repeated questions within one session are otherwise
      // indistinguishable).
      (content) => {
        if (sessionId) {
          this.emit(
            "btwContent",
            { question, requestId, content, type: "content" },
            sessionId,
          );
        }
      },
      (content) => {
        if (sessionId) {
          this.emit(
            "btwContent",
            { question, requestId, content, type: "thinking" },
            sessionId,
          );
        }
      },
      history,
      // 段标识让引擎在首次提问时 fork 一份父对话前缀、段内复用（spec
      // 「侧聊分段与上下文冻结」）；`closeBtw` 负责丢弃它。
      segmentId,
    );
  }

  /** 关闭一段侧聊：释放冻结前缀 + 中止在途的那一轮（spec 场景 6）。 */
  private async closeBtw(segmentId: string, sessionId?: string): Promise<null> {
    const entry = this.requireSession(sessionId);
    entry.agent.closeBtw(segmentId);
    return null;
  }

  private async abortMessage(
    params: { clearQueue?: boolean; resumeQueue?: boolean } | undefined,
    sessionId?: string,
  ): Promise<null> {
    const entry = this.requireSession(sessionId);
    // 中断 = 这一轮作废，挂在它身上的待审批也一起作废（spec ui/confirm-ui.md
    // 边界「中断本轮之后那张卡会残留吗」）。卡片现在各家都画在消息流里，不收就是
    // 一张「本轮已经结束、卡还在等」的僵尸卡；手机那页尤其明显 —— 它的卡靠
    // 「重读待审批」收，而这张表是它读的真相，不在这里删表里就一直留着一条没人
    // 会再答的请求。广播 `permissionResolved` 与「别处答完」同一条路径（撤卡
    // 幂等，本端自己已经撤过的客户端不会多出任何可见变化）。
    //
    // promise 也必须答掉：`toolManager.execute` 正 await 它，不 resolve 的话这次
    // 工具调用永远停在「跑着」，而回合的收尾（上下文落盘、turn 结束、队列续跑）
    // 全排在那个 await 之后 —— 中断看着生效了，会话却卡在半轮里。答案按「用户中止」
    // 给（`deny` + 那句取消文案），与点掉卡片同一语义，遥测照旧记成 user_abort。
    // 待审批记录的 `sessionId` 就是 `ctx.registeredSessionId`（= `agent.sessionId`），
    // 而 `sessions` 也按它做键 —— 走到这里的 `sessionId` 正是这个键。
    for (const [requestId, pending] of [...this.pendingPermissions]) {
      if (pending.sessionId !== sessionId) continue;
      this.pendingPermissions.delete(requestId);
      pending.resolve({
        behavior: "deny",
        message: OPERATION_CANCELLED_BY_USER,
      });
      this.emit("permissionResolved", { requestId }, sessionId);
    }
    entry.agent.abortMessage(params);
    return null;
  }

  private async clearMessages(sessionId?: string): Promise<null> {
    const entry = this.requireSession(sessionId);
    // `Agent.clearMessages` 会跑 SessionEnd hooks 并重开会话：等它落地再回执，
    // 否则宿主拿到 ok 之后立刻读到的还是旧会话。
    await entry.agent.clearMessages();
    return null;
  }

  /**
   * 「从这条消息 Fork」（spec ui/message-actions.md 故事 3）：复制转录到该消息所在
   * 那一轮结束为止；原会话一字不动。
   *
   * 本桥是多**会话**宿主（一个进程持有整张注册表），所以默认 `"detach"`：派生会话
   * 由这里另开一路注册进来，原 entry 继续跑它的——桌面端随后按「重挂一条已有会话」
   * 把新会话绑到 pane 上（`initialize({restoreSessionId})` 命中这里的 live entry，
   * 不会重复创建），远控页则直接切过去。只有一条会话槽位的宿主（JetBrains 那类靠
   * `restoreSession` 换会话的）显式传 `"interrupt"`，走 SDK 那条「先中断再切」的
   * 路，`onSessionIdChange` 照旧把本表的键搬到新 id。
   */
  private async branchSession(
    upToMessageId: string | undefined,
    sessionId?: string,
    mode?: "switch" | "interrupt" | "detach",
    workdir?: string,
  ): Promise<{ sessionId: string; title: string } | null> {
    const entry = this.requireSession(sessionId);
    const effective = mode ?? "detach";
    // 派生会话要有自己的工作树吗（spec `commands/branch-command.md`「派生不继承
    // 源会话的 worktree 归属」）：`detach` 是派生会话与源会话**同时活着**的那档，
    // 共用一棵树时删哪一条都会带走另一条的目录与临时分支，所以必须另建；单槽位
    // 宿主的 `switch` / `interrupt` 换绑后源会话不再运行，沿用原树即可。宿主
    // 自己建好树并指定了 `workdir` 时以宿主为准。
    const forkWorktree =
      workdir === undefined && effective === "detach"
        ? await this.createForkWorktree(
            entry.createdWorkdir,
            entry.createdWorktreeBranch,
          )
        : undefined;
    // 树是给派生会话建的：派生没成（空对话、复制失败、新会话起不来）就把它连同
    // 临时分支删掉，别在 git 里留一条没有会话认领的检出不归任何会话。
    const rollback = async (): Promise<void> => {
      if (!forkWorktree) return;
      if (await removeWorktree(forkWorktree.session).catch(() => false)) return;
      logger.warn(
        `Fork rollback left the worktree behind: path=${forkWorktree.session.path}`,
      );
    };

    let created: { sessionId: string; title: string } | null;
    try {
      created = await entry.agent.branchSession(undefined, {
        upToMessageId,
        mode: effective,
        ...(forkWorktree ? { workdir: forkWorktree.session.path } : {}),
      });
    } catch (error) {
      await rollback();
      throw error;
    }
    if (!created || effective !== "detach") {
      await rollback();
      return created;
    }
    // `detach` 只写了磁盘上的新转录，还没有人承载它。用「按 id 重挂一条已有会话」
    // 同一条路把它建成注册表里的一等公民：SessionStart（resume）照常触发，之后的
    // 读写都能按新 id 找到它；原 entry 一个字段都不动。
    try {
      await this.initialize({
        ...entry.storedConfig,
        workdir: workdir ?? forkWorktree?.session.path ?? entry.createdWorkdir,
        // 新会话在新树上，worktreeName 必须跟着换：它进的是工作树作用域与清理
        // 计划，沿用父会话的名字会让作用域指向一个不存在的路径。
        worktreeName:
          forkWorktree?.session.name ?? entry.storedConfig.worktreeName,
        isNewWorktree: forkWorktree ? false : entry.storedConfig.isNewWorktree,
        restoreSessionId: created.sessionId,
      });
    } catch (error) {
      // 派生会话没起来：连它在注册表里的半成品条目一起收掉，再删树。
      this.sessions.delete(created.sessionId);
      await rollback();
      throw error;
    }
    if (forkWorktree) {
      // 派生会话得知道自己在哪棵树上：源会话工作树里未提交的改动不在它这儿，
      // 而模型很容易默认「我刚才改的文件还在」。这条只进上下文、不打扰用户
      // （spec commands/branch-command.md 场景 7：派生会话知道自己在哪棵树上）。
      this.requireSession(created.sessionId).agent.addSystemReminder(
        `This conversation was forked from another session into a new git worktree ` +
          `at ${forkWorktree.session.path} (branch ${forkWorktree.session.branch}), ` +
          `cut from ${forkWorktree.baseBranch ?? "the source session's branch"} at fork time. ` +
          "Commits that existed then are here; uncommitted changes in the source " +
          "session's working tree are not. Verify a file is actually changed here " +
          "before building on it, and ask the user before bringing those edits over.",
      );
    }
    return created;
  }

  /**
   * 为派生会话新建一棵工作树（`detach` 档专用）。
   *
   * 判据是**会话起点**（`createdWorkdir`，不随 `cd` 变）是不是链接 git worktree：
   * 是才归它所有，才谈得上为派生再建一棵。基准取它**创建时**所在的分支（
   * `createdWorktreeBranch`，回落到路径布局推出 `worktree-<name>`），于是派生
   * 会话带着源会话已提交的进展起步；源会话工作树里未提交的改动不搬（spec 明记）。
   *
   * `WorktreeCreate` hook 托管的仓库不建：那个 hook 只在人新建的会话里跑，派生
   * 不该替用户执行它，直接拒绝并说明（对齐 Claude Code）。
   */
  private async createForkWorktree(
    createdWorkdir: string,
    createdWorktreeBranch: string | undefined,
  ): Promise<{ session: WorktreeSession; baseBranch?: string } | undefined> {
    const worktree = deriveWorktreeInfo(createdWorkdir);
    if (!worktree) return undefined;
    const config = loadMergedWaveConfig(worktree.repoRoot);
    if (worktree.hookBased || hasWorktreeCreateHook(config?.hooks)) {
      throw new RpcError(
        PROTOCOL_INTERNAL_ERROR,
        "这个仓库的 worktree 由 WorktreeCreate hook 管理：派生不会替你执行它。" +
          "请在主工作区新开一个会话来继续，或先把这条会话退出 worktree。",
      );
    }
    const baseBranch =
      createdWorktreeBranch ?? worktreeCreationBranch(worktree) ?? undefined;
    try {
      const session = await createWorktree(
        generateRandomName(),
        worktree.repoRoot,
        {
          baseBranch,
        },
      );
      return { session, baseBranch };
    } catch (error) {
      throw new RpcError(
        PROTOCOL_INTERNAL_ERROR,
        `派生会话创建 worktree 失败：${(error as Error).message}`,
      );
    }
  }

  private async rewindToMessage(
    messageId: string,
    sessionId?: string,
  ): Promise<{
    inputContent: string;
  }> {
    const entry = this.requireSession(sessionId);
    // 扫转录按 id 定位（同 id 多次出现取最后一次），不读整份线程：这条路上
    // 需要的只是「在完整线程里的位置」与「那段文本」。
    const target = await entry.agent.findRewindTarget(messageId);
    if (!target) {
      throw new RpcError(
        PROTOCOL_INTERNAL_ERROR,
        `Message not found: ${messageId}`,
      );
    }
    await entry.agent.truncateHistory(target.index);
    return { inputContent: target.content };
  }

  private async listRewindCheckpoints(sessionId?: string): Promise<{
    checkpoints: Array<{ id: string; content: string }>;
  }> {
    const entry = this.requireSessionForRead(sessionId);
    // 检查点表由 SDK 扫转录投影出来（`{id, content, index}`），这里只为页面
    // 摘掉它用不到的 `index`：回滚是另一次 `rewindToMessage` 调用，页面不需要
    // 位置。压缩 append-only 的同 id 去重也在 SDK 那侧做完了。
    const checkpoints = await entry.agent.getRewindCheckpoints();
    return {
      checkpoints: checkpoints.map(({ id, content }) => ({
        id,
        content: content.replace(/\s+/g, " ").trim(),
      })),
    };
  }

  private deleteQueuedMessage(index: number, sessionId?: string): null {
    const entry = this.requireSession(sessionId);
    entry.agent.removeQueuedMessage(index);
    return null;
  }

  private updateQueuedMessage(
    id: string,
    text: string,
    images: UserImage[] | undefined,
    sessionId?: string,
  ): { ok: boolean } {
    const entry = this.requireSession(sessionId);
    const ok = entry.agent.updateQueuedMessageById(id, {
      content: text,
      images: this.persistDataUrlImages(images),
    });
    return { ok };
  }

  private deleteQueuedMessageById(id: string, sessionId?: string): null {
    const entry = this.requireSession(sessionId);
    entry.agent.removeQueuedMessageById(id);
    return null;
  }

  /**
   * Read a session's display messages.
   *
   * With no parameters this returns the whole list the agent holds, read once
   * and cached nowhere. The parameters pick one page instead
   * (spec ui/message-rendering-system.md「首屏一页，上翻按需取更早」):
   *
   * - `limit` — the newest `limit` messages (首屏；远控页按单帧预算给 100).
   * - `before` — the page just above that id, read from the transcript
   *             (上翻取更早；压缩之前的历史走这条). Comes back with `hasMore`
   *             so the page knows when it reached the start of the session.
   * - `since` — everything appended after the given message id (catching up
   *             after a reconnect).
   *
   * `since` / `before` are positions, not version numbers: message ids are
   * stable, so a caller can name its last known message without the list
   * carrying a sequence number. The one failure that matters is the anchor
   * having been truncated away (rewind / clear) — there is no seq/version in
   * the store that could detect it otherwise — and that comes back as
   * `reset: true` (for `since`) or `anchorLost: true` (for `before`) so the
   * caller re-pulls / retries instead of guessing.
   *
   * Ids can repeat (old transcripts re-appended the preserved rounds at each
   * compact point), so anchors are resolved to their **last** occurrence:
   * "after `since`" means after the newest copy the caller could have seen.
   */
  private async getMessages(
    sessionId?: string,
    window?: MessageWindow,
  ): Promise<MessageWindowResult> {
    const entry = this.requireSessionForRead(sessionId);
    const contextUsagePercent = this.contextUsagePercentOf(entry.agent);

    // The validation is shared with the CLI front end (`RemoteControlCliHost`):
    // the phone's reconciliation rules belong to the wire contract, not to this
    // registry, and the two hosts must answer identically.
    let normalized: MessageWindow | undefined;
    try {
      normalized = normalizeMessageWindow(window);
    } catch (err) {
      if (err instanceof InvalidMessageWindowError) {
        throw new RpcError(PROTOCOL_INVALID_PARAMS, err.message);
      }
      throw err;
    }
    // The totals ride along with the window: the list starts at the last
    // compaction, so this reply is the only place a host can learn the
    // thread's size and its first user message (the session-title fallback).
    const threadSummary = entry.agent.getThreadSummary();
    // Trimmed on the way out, never in the agent's own list: no UI renders tool
    // pictures, and the agent has to keep them for the next request
    // (specs/ui/stdio-transport.md「工具图片的字节不下发 UI」). The trim is
    // copy-on-write, so a message with no picture keeps its identity.
    if (!normalized) {
      return {
        // `Agent.messages` already hands back a copy, so this reply is a
        // single-pass view for the host that asked once — do not copy again
        // (a long session makes this O(n) per call).
        messages: messagesForUi(entry.agent.messages),
        contextUsagePercent,
        threadSummary,
      };
    }
    const page = await entry.agent.getMessagePage(normalized);
    return {
      ...page,
      messages: messagesForUi(page.messages),
      contextUsagePercent,
      threadSummary,
    };
  }

  private async compact(
    customInstructions: string | undefined,
    sessionId?: string,
  ): Promise<null> {
    const entry = this.requireSession(sessionId);
    await entry.agent.compact(customInstructions);
    return null;
  }

  // ── Background tasks ──

  private getBackgroundTaskOutput(
    taskId: string,
    sessionId?: string,
  ): { output: ReturnType<Agent["getBackgroundTaskOutput"]> } {
    const entry = this.requireSessionForRead(sessionId);
    return { output: entry.agent.getBackgroundTaskOutput(taskId) };
  }

  private stopBackgroundTask(
    taskId: string,
    sessionId?: string,
  ): { success: boolean } {
    const entry = this.requireSession(sessionId);
    const success = entry.agent.stopBackgroundTask(taskId);
    return { success };
  }

  private async backgroundCurrentTask(sessionId?: string): Promise<null> {
    const entry = this.requireSession(sessionId);
    await entry.agent.backgroundCurrentTask();
    return null;
  }

  private async getWorkflowRuns(
    sessionId?: string,
  ): Promise<{ runs: SerializableWorkflowRun[] }> {
    const entry = this.requireSessionForRead(sessionId);
    const runs = await entry.agent.getWorkflowRuns();
    return {
      runs: runs.map((r) => {
        const { completionPromise, ...rest } = r;
        void completionPromise;
        return rest;
      }),
    };
  }

  private getWorkflowAgentActivity(
    runId: string,
    agentIndex: number,
    sessionId?: string,
  ): { activity: string } {
    const entry = this.requireSessionForRead(sessionId);
    return entry.agent.getWorkflowAgentActivity(runId, agentIndex);
  }

  private stopWorkflowRun(
    runId: string,
    sessionId?: string,
  ): { success: boolean } {
    const entry = this.requireSession(sessionId);
    entry.agent.stopWorkflowRun(runId);
    return { success: true };
  }

  // ── Permissions ───────────────────────────────────────────────

  private async setPermissionMode(
    mode: PermissionMode,
    sessionId?: string,
  ): Promise<null> {
    const entry = this.requireSession(sessionId);
    await entry.agent.setPermissionMode(mode);
    return null;
  }

  private getPermissionMode(sessionId?: string): { mode: PermissionMode } {
    const entry = this.requireSessionForRead(sessionId);
    return { mode: entry.agent.getPermissionMode() };
  }

  /**
   * 本会话此刻生效的附加目录（配置里的 `permissions.additionalDirectories` 与
   * 本会话临时授权的合并去重，正是系统提示词里列出的那一份）。只读快照，
   * 不触发模型请求 —— `Agent.getAdditionalDirectories()` 已经是这个口径。
   */
  private getAdditionalDirectories(sessionId?: string): string[] {
    const entry = this.requireSessionForRead(sessionId);
    return entry.agent.getAdditionalDirectories();
  }

  /**
   * Records what the editor host saw happen to the last suggestion —
   * `displayed` when it rendered the ghost text, `accepted` when the user took
   * it. The outcome is the only thing the host reports: the model and the
   * language stay on this side, derived when the completion was produced.
   */
  private reportCompletionOutcome(
    outcome: "displayed" | "accepted",
    sessionId?: string,
  ): { ok: true } {
    const entry = this.requireSessionForRead(sessionId);
    if (outcome !== "displayed" && outcome !== "accepted") {
      throw new RpcError(
        PROTOCOL_INTERNAL_ERROR,
        "outcome must be 'displayed' or 'accepted'",
      );
    }
    entry.agent.reportCompletionOutcome(outcome);
    return { ok: true };
  }

  /** The next-edit twin: same validation, its own metric series in the SDK. */
  private reportNextEditOutcome(
    outcome: "displayed" | "accepted",
    sessionId?: string,
  ): { ok: true } {
    const entry = this.requireSessionForRead(sessionId);
    if (outcome !== "displayed" && outcome !== "accepted") {
      throw new RpcError(
        PROTOCOL_INTERNAL_ERROR,
        "outcome must be 'displayed' or 'accepted'",
      );
    }
    entry.agent.reportNextEditOutcome(outcome);
    return { ok: true };
  }

  /**
   * Returns the current plan file path and its contents for the session.
   * When the path generation is still in flight (e.g. the host just switched
   * to plan mode via setPermissionMode), awaits it so the caller can read the
   * plan before triggering a query (the plan mode reminder needs the path).
   */
  private async getPlanFile(sessionId?: string): Promise<{
    path: string | null;
    content: string | null;
  }> {
    const entry = this.requireSessionForRead(sessionId);
    const agent = entry.agent;
    const planPath =
      agent.getPlanFilePath() ?? (await agent.awaitPlanFilePath());
    if (!planPath) {
      return { path: null, content: null };
    }
    try {
      const content = await readFile(planPath, "utf8");
      return { path: planPath, content };
    } catch (error) {
      logger?.warn("Failed to read plan file", error);
      return { path: planPath, content: null };
    }
  }

  // ── MCP ───────────────────────────────────────────────────────

  private getMcpServers(sessionId?: string): { servers: McpServerStatus[] } {
    const entry = this.requireSessionForRead(sessionId);
    return { servers: entry.agent.getMcpServers() };
  }

  private async connectMcpServer(
    serverName: string,
    sessionId?: string,
  ): Promise<{ success: boolean }> {
    const entry = this.requireSession(sessionId);
    const success = await entry.agent.connectMcpServer(serverName);
    return { success };
  }

  private async disconnectMcpServer(
    serverName: string,
    sessionId?: string,
  ): Promise<{ success: boolean }> {
    const entry = this.requireSession(sessionId);
    const success = await entry.agent.disconnectMcpServer(serverName);
    return { success };
  }

  /**
   * Pasted callback URL / code for an MCP authorization in flight. The flow lives
   * in the session's own agent (the loopback listener belongs to it), so this
   * must reach that session — never a freshly constructed `McpOAuthService`,
   * which would own no listener and know nothing about that flow.
   */
  private async completeMcpAuthorization(
    serverName: string,
    value: string,
    sessionId?: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const entry = this.requireSession(sessionId);
    return await entry.agent.completeMcpAuthorization(serverName, value);
  }

  private async reauthorizeMcpServer(
    serverName: string,
    sessionId?: string,
  ): Promise<{ success: boolean }> {
    const entry = this.requireSession(sessionId);
    const success = await entry.agent.reauthorizeMcpServer(serverName);
    return { success };
  }

  private async clearMcpAuthorization(
    serverName: string,
    sessionId?: string,
  ): Promise<{
    ok: boolean;
    revoked: boolean;
    kept: number;
    note?: string;
    error?: string;
  }> {
    const entry = this.requireSession(sessionId);
    return await entry.agent.clearMcpAuthorization(serverName);
  }

  private async removeMcpServer(
    scope: "user" | "project",
    serverName: string,
    sessionId?: string,
  ): Promise<{ success: boolean }> {
    const entry = this.requireSession(sessionId);
    const success = await entry.agent.removeMcpServer(scope, serverName);
    return { success };
  }

  private getMcpConfigPaths(sessionId?: string): {
    userPath: string | null;
    projectPath: string | null;
  } {
    const entry = this.requireSessionForRead(sessionId);
    return {
      userPath: entry.agent.getUserMcpConfigPath(),
      projectPath: entry.agent.getProjectMcpConfigPath(),
    };
  }

  // ── Commands ──────────────────────────────────────────────────

  /**
   * The popup's rows: the agent's own commands (skills / custom / plugin) plus
   * the host-local table for the front end that asked.
   *
   * `surface` is optional on purpose: a client that predates the field asks
   * without it and gets exactly what it got before (the SDK half), instead of
   * being handed rows it has no handling for. Unknown values are dropped the
   * same way by `parseHostSurface`.
   */
  private async getSlashCommands(
    sessionId?: string,
    surface?: HostSurface,
  ): Promise<{ commands: SlashCommandInfo[] }> {
    const entry = this.requireSessionForRead(sessionId);
    const agentCommands = (await entry.agent.getSlashCommands()).map(
      (command) => toSlashCommandInfo(command),
    );
    if (!surface) return { commands: agentCommands };
    const hostCommands = hostSlashCommandsFor(surface);
    // 宿主本地命令（`/config`、`/clear`…）是各前端自己实现的动作，不在 SDK 的
    // 命令表里 —— 所以 mod 注册同名命令时 SDK 查不到。这里反向兜住：宿主那份
    // 胜出，同名的 agent 侧命令丢掉并记一条 warn，免得用户敲 `/config` 时跑进
    // 一个插件的流程。
    const hostNames = new Set(hostCommands.map((command) => command.name));
    return {
      commands: [
        ...agentCommands.filter((command) => {
          if (!hostNames.has(command.name)) return true;
          logger.warn(
            `[Wave] 命令 /${command.name} 与宿主本地命令同名，列表里丢弃 agent 侧那一条`,
          );
          return false;
        }),
        ...hostCommands,
      ],
    };
  }

  private getSubagentConfigurations(sessionId?: string): {
    configurations: SubagentConfiguration[];
  } {
    const entry = this.requireSessionForRead(sessionId);
    return { configurations: entry.agent.getSubagentConfigurations() };
  }

  private getSkillMetadata(sessionId?: string): { skills: SkillMetadata[] } {
    const entry = this.requireSessionForRead(sessionId);
    return { skills: entry.agent.getSkillMetadata() };
  }

  private async getContextBreakdown(
    sessionId?: string,
  ): Promise<ContextBreakdown> {
    const entry = this.requireSessionForRead(sessionId);
    return await entry.agent.getContextBreakdown();
  }

  /**
   * 会话用量快照（spec `ecosystem/plugin-mods.md`「会话用量」）：`Agent` 上本来
   * 就是同步的只读快照，这里不加工也不换算，字段原样回给宿主。
   */
  private getSessionUsage(sessionId?: string): ModSessionUsage {
    const entry = this.requireSessionForRead(sessionId);
    return entry.agent.getSessionUsage();
  }

  /**
   * `/export` 的归档形态：可读版 + 清单 + 原始字节，全部在**本进程所在机器**上算。
   *
   * 为什么在这里而不是让桌面主进程自己读文件：远端（ssh / WSL）会话的转录在
   * 那台机器的 `~/.wave/projects/…` 里，主进程连路径都拼不出来。所以「读转录」
   * 这一步必须发生在拥有它的 `wave --stdio` 子进程里，主进程只负责落盘打包。
   *
   * 读失败（含被 `cleanupPeriodDays` 清理）由 SDK 抛
   * `TranscriptUnavailableError`。RPC 只把 `message` 送过线（`code` 里没有第三
   * 个字段），所以在这里就把「没了」与「读不了」换成两句不同的话，宿主原样展示。
   */
  private async handleExportTranscript(
    params: { appVersion?: string; platform?: string },
    sessionId?: string,
  ): Promise<TranscriptExportArchive> {
    const entry = this.requireSessionForRead(sessionId);
    const agent = entry.agent;
    const model = agent.getModelConfig().model;
    try {
      return await exportTranscriptArchive({
        transcriptPath: agent.sessionFilePath,
        // 转录头没写工作目录时的兜底用**会话起点**：`currentWorkdir` 会被会话里的
        // `cd` 带跑偏，而导出的清单要回答「这个会话是在哪儿开的」。
        workdir: agent.sessionWorkdir,
        ...(model ? { model } : {}),
        ...(params.appVersion ? { appVersion: params.appVersion } : {}),
        ...(params.platform ? { platform: params.platform } : {}),
      });
    } catch (error) {
      if (error instanceof TranscriptUnavailableError) {
        throw new RpcError(
          PROTOCOL_INTERNAL_ERROR,
          describeTranscriptUnavailable(error),
        );
      }
      throw error;
    }
  }

  private async deleteSkill(
    name: string,
    sessionId?: string,
  ): Promise<{ success: boolean }> {
    const entry = this.requireSession(sessionId);
    const success = await entry.agent.deleteSkill(name);
    return { success };
  }

  private async deleteSubagent(
    name: string,
    sessionId?: string,
  ): Promise<{ success: boolean }> {
    const entry = this.requireSession(sessionId);
    const success = await entry.agent.deleteSubagent(name);
    return { success };
  }

  private async getHooksByScope(
    scope: "user" | "project" | "plugin",
    sessionId?: string,
  ): Promise<{
    hooks: Partial<Record<string, unknown[]>>;
    configPath: string | null;
  }> {
    const entry = this.requireSessionForRead(sessionId);
    const hooks = await entry.agent.getHooksByScope(scope);
    // 回带该 scope 钩子所在 settings.json 的绝对路径（宿主 GUI 打开文件用；
    // plugin 钩子来自代码而非配置文件 → null）。
    const configPath =
      scope === "plugin" ? null : entry.agent.getHookConfigPath(scope);
    return { hooks, configPath };
  }

  private async deleteHook(
    scope: "user" | "project",
    hookName: string,
    sessionId?: string,
  ): Promise<{ success: boolean }> {
    const entry = this.requireSession(sessionId);
    await entry.agent.deleteHook(scope, hookName);
    return { success: true };
  }

  // ── File / History (global) ───────────────────────────────────

  private async searchFiles(
    params: SearchFilesParams,
    sessionId?: string,
  ): Promise<{ files: Awaited<ReturnType<typeof searchFiles>> }> {
    const files = await searchFiles(params.query, {
      maxResults: params.maxResults,
      workingDirectory:
        params.workdir || this.getSessionWorkdir(sessionId) || process.cwd(),
    });
    return { files };
  }

  /**
   * Writes an uploaded file (from the desktop/webview "+上传文件" flow) into the
   * artifacts dir on THIS machine — i.e. where the agent runs. Remote sessions
   * call this over the ssh tunnel so the returned path is reachable by the
   * remote agent's tools; local sessions never hit this (desktop writes locally
   * itself).
   */
  private async writeArtifactFile(params: {
    name: string;
    contentBase64: string;
  }): Promise<{ path: string }> {
    // Artifacts are keyed by basename only — reject anything that could escape
    // the artifacts dir via path traversal.
    const safeName = basename(params.name || "");
    if (!safeName || safeName === "." || safeName === "..") {
      throw new RpcError(
        PROTOCOL_INVALID_PARAMS,
        `Invalid artifact file name: ${params.name}`,
      );
    }
    const artifactsDir = join(tmpdir(), "wave-artifacts");
    mkdirSync(artifactsDir, { recursive: true });
    let finalPath = join(artifactsDir, safeName);
    let counter = 1;
    while (existsSync(finalPath)) {
      const ext = extname(safeName);
      const baseName = basename(safeName, ext);
      finalPath = join(artifactsDir, `${baseName}_${counter}${ext}`);
      counter++;
    }
    writeFileSync(finalPath, Buffer.from(params.contentBase64 || "", "base64"));
    return { path: finalPath };
  }

  private async getPromptHistory(
    workdir?: string,
    sessionId?: string,
  ): Promise<{
    history: Awaited<ReturnType<typeof PromptHistoryManager.getHistory>>;
  }> {
    const history = await PromptHistoryManager.getHistory({
      workdir: workdir || this.getSessionWorkdir(sessionId),
    });
    return { history };
  }

  private async searchPromptHistory(
    query: string,
    workdir?: string,
    sessionId?: string,
  ): Promise<{
    history: Awaited<ReturnType<typeof PromptHistoryManager.searchHistory>>;
  }> {
    const history = await PromptHistoryManager.searchHistory(query, {
      workdir: workdir || this.getSessionWorkdir(sessionId),
    });
    return { history };
  }

  // ── canUseTool flow ───────────────────────────────────────────

  private canUseTool(
    context: ToolPermissionContext,
    ctx: SessionContext,
  ): Promise<PermissionDecision> {
    const requestId = `perm_${++this.permissionCounter}`;
    return new Promise<PermissionDecision>((resolve) => {
      this.pendingPermissions.set(requestId, {
        resolve,
        sessionId: ctx.registeredSessionId,
        context,
      });
      this.emit(
        "permissionRequest",
        remoteWire.permissionRequest(requestId, context),
        ctx.registeredSessionId,
      );
    });
  }

  /** Attach snapshot: re-surface approvals that are still pending after a
   * client disconnected (daemon mode). Responding to any listed requestId
   * resolves the in-process promise. */
  private listPendingPermissions(): {
    requests: Array<{
      requestId: string;
      sessionId?: string;
      context: ToolPermissionContext;
    }>;
  } {
    return {
      requests: [...this.pendingPermissions.entries()].map(
        ([requestId, entry]) => ({
          requestId,
          sessionId: entry.sessionId,
          context: entry.context,
        }),
      ),
    };
  }

  /** Daemon list: expose the in-memory session registry (live sessions only,
   * not disk-scanning). Registration order is preserved. The working directory
   * shown is the session's recorded creation workdir (stable identity), not the
   * live value that drifts with in-session `cd`.
   *
   * A session mid-rebuild (`transitioning`, see `SessionEntry`) reports
   * `isLoading: true`: its outgoing agent has already been aborted by the
   * teardown, so its own flag reads false while the replacement is still being
   * built — reporting that would hand a `wait` the "listed + not busy"
   * combination it settles on. "Not idle" is the honest reading of "this session
   * has no agent right now", and it can only make a waiter wait.
   *
   * `hasRunningBackgroundWork` / `hasPendingMessages` are the other two halves of
   * the idle predicate `wait` / `status` share with `wave -p` (print mode): a
   * session whose foreground turn has ended can still own a running background
   * bash task or subagent, and the last such task flips to `completed` before its
   * completion notification is enqueued for the main agent's follow-up turn —
   * reading only `isLoading` reports "done" in both cases. They are read from the
   * live agent here rather than tracked separately, and mirror it as-is: the
   * rebuild window above is already covered by `isLoading`, so there is no need
   * to also claim a `transitioning` session owns background work it doesn't.
   *
   * The three label fields are additive (an older CLI simply ignores them) and
   * exist for the remote-control page: it lists **this process's** sessions —
   * the only ones it can actually open — and cannot read the machine's disk, so
   * the title material and the ordering key have to come off the live agent
   * rather than from `listSessions`, which reads jsonl and would offer it
   * sessions that are not loaded here (spec remote-control「Web 页作为第五种宿主」
   * 场景 2）。 */
  private listDaemonSessions(): {
    sessions: Array<{
      sessionId: string;
      sessionCwd: string;
      isLoading: boolean;
      hasRunningBackgroundWork: boolean;
      hasPendingMessages: boolean;
      messageCount: number;
      /** User-set title; wins over `firstMessage` in the UI. */
      customTitle?: string;
      /** First real user message — the label when no custom title is set. */
      firstMessage?: string;
      /** Last display message's timestamp: the session list's ordering key. */
      lastActiveAt?: string;
      /**
       * The linked git worktree this session was created in, when it was.
       * Present only for worktree sessions — absent means "not a worktree, or
       * cannot tell", and the remote page reads it as "deleting this session
       * will not touch a worktree". Change counts are deliberately NOT here:
       * they cost git calls per row, and the list is rebuilt on every reconnect
       * / snapshot / page open. The page asks for them on demand instead, via
       * `getSessionWorktreeChanges`.
       */
      worktree?: {
        path: string;
        branch: string;
        repoRoot: string;
        hookBased: boolean;
      };
    }>;
  } {
    return {
      sessions: [...this.sessions.entries()].map(([sessionId, entry]) => {
        const customTitle = entry.agent.customTitle;
        // Totals come from the agent's counters, not from `displayMessages`:
        // that is only the resident tail now, so its length and its first
        // message are no longer the thread's.
        const summary = entry.agent.getThreadSummary();
        const firstMessage = summary.firstUserText;
        const lastActiveAt = summary.lastActiveAt;
        // Derived from the creation workdir (not the live one) and fs-only —
        // see `deriveWorktreeInfo` for why this must not shell out to git.
        const worktree = deriveWorktreeInfo(entry.createdWorkdir);
        return {
          sessionId,
          sessionCwd: entry.createdWorkdir,
          isLoading: entry.transitioning === true || entry.agent.isLoading,
          hasRunningBackgroundWork: entry.agent.hasRunningBackgroundWork,
          hasPendingMessages: entry.agent.hasPendingMessages,
          messageCount: summary.messageCount,
          ...(customTitle ? { customTitle } : {}),
          ...(firstMessage ? { firstMessage } : {}),
          ...(lastActiveAt ? { lastActiveAt } : {}),
          ...(worktree ? { worktree } : {}),
        };
      }),
    };
  }

  /**
   * Route the `remoteControl*` RPCs to the daemon's controller.
   *
   * `connect` / `disconnect` change the relay session; all three return the
   * same snapshot so a caller can render the result without a second round
   * trip (and a caller that only wanted to read gets `remoteControlStatus`).
   *
   * `connect` carries the optional label the user gave this machine
   * (`wave remote-control on <name>`), which the relay hands to the phone so
   * its computer list can tell two of the user's computers apart.
   */
  private remoteControlRequest(
    method: string,
    params: Record<string, unknown>,
  ): RemoteControlSnapshot {
    const controller = this.remoteControl?.();
    if (!controller) {
      throw new RpcError(
        PROTOCOL_INVALID_PARAMS,
        "Remote control is not enabled on this process (set enableRemoteControl: true).",
      );
    }
    if (method === "remoteControlConnect") {
      const name = typeof params.name === "string" ? params.name : undefined;
      controller.connect(name);
    } else if (method === "remoteControlDisconnect") {
      controller.disconnect();
    }
    return controller.getSnapshot();
  }

  /**
   * Per-session status for the remote-control signal.
   *
   * The relay forwards bytes without looking inside them, so it can never
   * discover that somebody is waiting on an approval — and "push to the phone
   * when a session is stuck on the user" is the whole point of the feature.
   * The machine therefore reports one word per session, carrying no content:
   * ids and a status, nothing else.
   *
   * `running` includes background work: read from a phone there is no terminal
   * to glance at, so "something is still in flight" is the useful meaning of
   * busy rather than the narrower "a model turn is streaming".
   */
  listSessionStatuses(): Array<{
    sessionId: string;
    status: "running" | "idle" | "requires_action";
  }> {
    const awaiting = new Set<string>();
    for (const entry of this.pendingPermissions.values()) {
      if (entry.sessionId) awaiting.add(entry.sessionId);
    }
    return [...this.sessions.entries()].map(([sessionId, entry]) => {
      let status: "running" | "idle" | "requires_action" = "idle";
      if (awaiting.has(sessionId)) {
        status = "requires_action";
      } else if (
        entry.transitioning === true ||
        entry.agent.isLoading ||
        entry.agent.hasRunningBackgroundWork
      ) {
        status = "running";
      }
      return { sessionId, status };
    });
  }

  // ── Who is watching (spec core/session-consumers.md) ─────────
  /**
   * A page asked something about this session, so it is following it: the agent
   * was built for a terminal, but a page can draw what a terminal cannot, which
   * is what makes `SendUserFile` declarable from the next turn on.
   *
   * Runs on **every** inbound relay frame, so it stays a field write: the set
   * lives on the agent and `setAttachedConsumers` fires the change callback only
   * when it actually moved. An unknown id is a page racing a session that has
   * already been destroyed — nothing to record.
   */
  onPageAttached(sessionId: string): void {
    this.sessions.get(sessionId)?.agent.setAttachedConsumers(["remote-page"]);
  }

  /**
   * The link is gone, so no page can be following anything through it. All
   * sessions, not one: the relay's frames carry no page identity, and the page
   * re-announces itself with its first request after it reconnects.
   */
  onPageDetached(): void {
    for (const entry of this.sessions.values()) {
      entry.agent.setAttachedConsumers([]);
    }
  }

  // ── Auth (global) ────────────────────────────────────────────
  /**
   * 认证状态 + **凭据形态**（spec desktop-account.md「账户卡片 · 认证方式」）。
   *
   * `isAuthenticated` 只回答「有没有 SSO token」；宿主据此渲染卡片与发送入口会
   * 把「key 写在 settings.json 里」的人判成没有凭据（卡片显示登录按钮、输入框
   * 被锁）。故同一次查询里一并给出 `credential`，优先级与 SDK 的
   * `resolveGatewayConfig` 对齐：企业账号 > 自定义网关 > 无凭据。
   */
  private async getAuthStatus(): Promise<{
    isAuthenticated: boolean;
    credential: AccountCredential;
    user: { id: string; email?: string } | undefined;
    serverUrl: string;
  }> {
    const authService = AuthService.getInstance();
    await authService.checkAndRefreshTokenIfNeeded();
    const isAuthenticated = authService.isSSOAuthenticated();
    return {
      isAuthenticated,
      credential: this.resolveCredential(isAuthenticated),
      user: authService.getAuthUser(),
      serverUrl: authService.getServerUrl(),
    };
  }

  /**
   * 凭据形态。**判据只有这一处**——消费方（宿主 / webview）不得自己读配置推断。
   *
   * 网关层的取值顺序与 `resolveGatewayConfig` 一致：
   * - 无 SSO：先问一个活着的会话的 `getGatewayConfig()`（与真实请求同源，已合并
   *   用户 / 项目 / 远端三层 `env`），没有会话时退回「用户级 settings.json 的
   *   `env`（`loadUserConfigEnv`）→ OS 环境变量」。
   * - 有 SSO：**不能**用 `getGatewayConfig()`（它此时返回 SSO 凭据），回落的那份
   *   网关只能从配置层读——卡片要靠它给「退出登录」项写后果。
   *
   * 注意 `setEnvironmentVars` 只把 `WAVE_SERVER_URL` 镜像进 `process.env`，网关
   * 凭据留在会话快照里，所以只看 `process.env` 会把配好的人判成无凭据。
   */
  private resolveCredential(isAuthenticated: boolean): AccountCredential {
    const gateway = isAuthenticated
      ? this.configuredGatewayCredential()
      : (this.sessionGatewayCredential() ?? this.configuredGatewayCredential());
    if (isAuthenticated) {
      // 企业账号生效中；`gateway` 仅表示「退出登录后会落到的那份」。
      return gateway ? { kind: "sso", gateway } : { kind: "sso" };
    }
    return gateway ? { kind: "gateway", gateway } : { kind: "none" };
  }

  /** 活着的会话真正解析出来的网关配置（无 SSO 时它就是要发出去的那一份）。 */
  private sessionGatewayCredential(): { host: string | null } | null {
    for (const entry of this.sessions.values()) {
      const gateway = entry.agent.getGatewayConfig();
      if (gateway.apiKey) return { host: hostOfBaseUrl(gateway.baseURL) };
    }
    return null;
  }

  /**
   * 配置层的网关凭据：用户级 settings.json 的 `env` 优先于 OS 环境变量（与
   * `resolveGatewayConfig` 的 `env（settings.json）> process.env` 同序）。
   */
  private configuredGatewayCredential(): { host: string | null } | null {
    const userEnv = loadUserConfigEnv();
    const pick = (key: "WAVE_API_KEY" | "WAVE_BASE_URL"): string | undefined =>
      userEnv[key]?.trim() || process.env[key]?.trim() || undefined;
    const apiKey = pick("WAVE_API_KEY");
    if (!apiKey) return null;
    return { host: hostOfBaseUrl(pick("WAVE_BASE_URL")) };
  }

  private async getAccountInfo(): Promise<{
    /**
     * 计费结论（套餐两根条 + 到期日 + 降级原因），形状见 codechat `GET /api/v1/account` → `billing`
     * （判定出自与 proxy 扣费同一份代码）。本层只转发、不解析；具体形状由 wave-webview-fixtures
     * 的 AccountBillingInfo 在宿主/卡片侧约束。
     */
    billing?: unknown;
    apiQuota?: { limit: number | null; used: number } | null;
  }> {
    const authService = AuthService.getInstance();
    await authService.checkAndRefreshTokenIfNeeded();
    if (!authService.isSSOAuthenticated()) return {};
    const token = authService.getSSOToken();
    if (!token) return {};
    const response = await fetch(
      `${authService.getServerUrl()}/api/v1/account`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    if (!response.ok) {
      // 401 / 5xx — 让调用方（desktop host）保留上次成功数据（spec 场景 9）。
      throw new Error(`Account query failed (${response.status})`);
    }
    return (await response.json()) as {
      billing?: unknown;
      apiQuota?: { limit: number | null; used: number } | null;
    };
  }

  private async login(
    serverUrl?: string,
  ): Promise<{ user: { id: string; email?: string } | undefined }> {
    const authService = AuthService.getInstance();
    await authService.login({
      onAuthUrl: (url: string) => {
        this.emit("authUrl", { url });
      },
      serverUrl,
    });
    return { user: authService.getAuthUser() };
  }

  private async logout(): Promise<null> {
    const authService = AuthService.getInstance();
    await authService.clearAuth();
    return null;
  }

  // ── Memory files (settings UI) ───────────────────────────────

  /**
   * Read a memory file for the settings UI: user-level reads
   * ~/.wave/AGENTS.md, project-level reads <workdir>/AGENTS.md, personal reads
   * <workdir>/AGENTS.local.md (CLAUDE.local.md fallback — private to this user
   * but specific to this repository).
   *
   * The read goes straight to disk, never through the agent: the SDK's
   * `readRaw*Memory` collapses "file is missing" and "file could not be read"
   * into `""`, and the editor has to tell those apart (spec 场景 8 / 10 —
   * reporting a failed read as an empty file invites one save to wipe it).
   * Reading never creates the file either, so opening the settings page leaves
   * no untracked file behind.
   *
   * The reply carries what the read-only and save guards need: `exists`,
   * `readable`, and the `hash` of exactly the text returned in `content`
   * (unexpanded — `@include` references stay as written). A missing file answers
   * `exists:false, hash:null` — "nothing to edit yet" — deliberately distinct
   * from an existing but empty file, whose hash is the hash of "".
   */
  private async getAgentsContent(
    scope: "user" | "project" | "local",
    workdir?: string,
    sessionId?: string,
  ): Promise<{
    scope: "user" | "project" | "local";
    content: string;
    path: string;
    exists: boolean;
    readable: boolean;
    hash: string | null;
    error?: string;
  }> {
    const agent = this.sessions.get(sessionId ?? "")?.agent;
    // The user tier is exactly the file a save writes. The SDK additionally
    // falls back to ~/.claude/AGENTS.md while ~/.wave/AGENTS.md still holds the
    // default template; the editor must not, or it would show one file and save
    // into another — and the hash of "what you saw" would not be the hash of the
    // file the save is checked against.
    const candidates =
      scope === "user"
        ? [this.getUserMemoryFilePath()]
        : memoryTierCandidates(
            scope,
            requireMemoryWorkdir(scope, workdir, agent?.sessionWorkdir),
          );
    // Content and hash come out of the same read, so "what the editor shows" and
    // "what a later save has to match" can never drift apart.
    const snapshot = await readMemoryTierSnapshot(candidates);
    return { scope, ...snapshot };
  }

  /**
   * Write a memory file from the settings UI: user-level writes
   * ~/.wave/AGENTS.md, project-level writes <workdir>/AGENTS.md, personal writes
   * <workdir>/AGENTS.local.md (never CLAUDE.local.md). Goes through the live
   * agent when available so its memory caches are invalidated.
   *
   * `expectedHash` is the hash the editor loaded (see `getAgentsContent`), and
   * guards against clobbering a file someone else changed in the meantime:
   * `null` means "the file did not exist when I loaded it", a hex string means
   * "…and its content hashed to this". Omitting it keeps the old unguarded
   * behaviour, so hosts that never learned about hashes still save (spec 场景
   * 13). A mismatch writes nothing and answers `conflict:true`.
   */
  private async setAgentsContent(
    scope: "user" | "project" | "local",
    content: string,
    workdir?: string,
    sessionId?: string,
    expectedHash?: string | null,
  ): Promise<{
    ok: boolean;
    scope: "user" | "project" | "local";
    path?: string;
    conflict?: boolean;
    error?: string;
  }> {
    const agent = this.sessions.get(sessionId ?? "")?.agent;
    if (scope === "user") {
      const path = this.getUserMemoryFilePath();
      const guard = await memorySaveConflict([path], expectedHash);
      if (guard?.kind === "conflict")
        return { ok: false, scope, path, conflict: true, error: guard.message };
      if (guard) return { ok: false, scope, path, error: guard.message };
      if (agent) {
        await agent.writeUserMemoryContent(content);
      } else {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, content, "utf-8");
      }
      return { ok: true, scope, path };
    }
    // Same anchor as the read path above: project-level config belongs to the
    // directory the session was opened in (`sessionWorkdir`, the immutable
    // one), never to `currentWorkdir` — a `cd` in Bash must not redirect a save
    // into another project's AGENTS.md.
    const resolvedWorkdir = requireMemoryWorkdir(
      scope,
      workdir,
      agent?.sessionWorkdir,
    );
    const candidates = memoryTierCandidates(scope, resolvedWorkdir);
    // The write always targets the canonical name; the guard compares against the
    // very same file(s) the editor read, so a save that followed a legacy-file
    // read (`CLAUDE.md` / `CLAUDE.local.md`) is still recognised as unchanged.
    const [path] = candidates;
    const guard = await memorySaveConflict(candidates, expectedHash);
    if (guard?.kind === "conflict")
      return { ok: false, scope, path, conflict: true, error: guard.message };
    if (guard) return { ok: false, scope, path, error: guard.message };
    if (scope === "local") {
      if (agent) {
        await agent.writeLocalMemoryContent(resolvedWorkdir, content);
      } else {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, content, "utf-8");
      }
    } else if (agent) {
      await agent.writeProjectMemoryContent(resolvedWorkdir, content);
    } else {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, "utf-8");
    }
    return { ok: true, scope, path };
  }

  private getUserMemoryFilePath(): string {
    return join(homedir(), ".wave", "AGENTS.md");
  }

  // ── Plugins (global) ─────────────────────────────────────────

  private getPluginCore(workdir?: string, sessionId?: string): PluginCore {
    const resolvedWorkdir =
      workdir || this.getSessionWorkdir(sessionId) || process.cwd();
    if (!this.pluginCore || this.pluginCoreWorkdir !== resolvedWorkdir) {
      this.pluginCore = new PluginCore(resolvedWorkdir);
      this.pluginCoreWorkdir = resolvedWorkdir;
    }
    return this.pluginCore;
  }

  private async listPlugins(workdir?: string, sessionId?: string) {
    const core = this.getPluginCore(workdir, sessionId);
    const { plugins, mergedEnabled } = await core.listPlugins();
    return {
      plugins: plugins.map((p) => {
        const pluginId = `${p.name}@${p.marketplace}`;
        return {
          id: pluginId,
          name: p.name,
          description: p.description,
          marketplace: p.marketplace,
          installed: p.installed,
          version: p.version,
          latestVersion: p.latestVersion,
          // 启停态与加载同源（spec ecosystem/plugin A-019）：加载器只在值为 true 时
          // 装载，列表就不能用「不是 false」这种更宽松的口径，否则会出现「开关显示
          // 开、实际没装载」。
          enabled: mergedEnabled[pluginId] === true,
          scope: p.scope,
          // 托管下发的键（A-024 / A-026）：webview 据此把启停按钮置灰并给出原因，
          // 不再自己猜「有没有被组织管」。`managed` = 组织在管（胶囊 + 不给卸载），
          // `locked` = 组织钉死了启用状态（只有 required 档）。
          managed: p.managed,
          locked: p.locked,
        };
      }),
    };
  }

  private async installPlugin(
    pluginId: string,
    scope?: Scope,
    workdir?: string,
    sessionId?: string,
  ) {
    return this.getPluginCore(workdir, sessionId).installPlugin(
      pluginId,
      scope,
    );
  }

  private async uninstallPlugin(
    pluginId: string,
    scope?: Scope,
    workdir?: string,
    sessionId?: string,
  ) {
    await this.getPluginCore(workdir, sessionId).uninstallPlugin(
      pluginId,
      scope,
    );
    return null;
  }

  private async enablePlugin(
    pluginId: string,
    scope?: Scope,
    workdir?: string,
    sessionId?: string,
  ) {
    return this.getPluginCore(workdir, sessionId).enablePlugin(pluginId, scope);
  }

  private async disablePlugin(
    pluginId: string,
    scope?: Scope,
    workdir?: string,
    sessionId?: string,
  ) {
    return this.getPluginCore(workdir, sessionId).disablePlugin(
      pluginId,
      scope,
    );
  }

  /**
   * `/reload-plugins`：把磁盘上的插件状态就地换装进**本进程内全部活跃会话**
   * （spec ecosystem/plugin.md「插件变更的就地重载」）。不重建会话、sessionId
   * 不变；没有活跃会话时也返回成功——新会话创建时会按磁盘状态自然装载。
   *
   * 每个会话读的是同一份磁盘状态，因此取任一份结果汇报即可（各会话的差异只体现
   * 在各自注册表的可见性上）。失败不回滚，原样回传给宿主提示。
   */
  private async reloadPlugins(): Promise<PluginReloadResult> {
    const results = await Promise.all(
      [...this.sessions.values()].map((entry) => entry.agent.reloadPlugins()),
    );
    return results[0] ?? { plugins: [], failures: [] };
  }

  private async getProjectSettings(
    workdir?: string,
    sessionId?: string,
  ): Promise<{ enabledPlugins: Record<string, boolean> }> {
    return {
      enabledPlugins: this.getPluginCore(
        workdir,
        sessionId,
      ).getMergedEnabledPlugins(),
    };
  }

  /**
   * Read the hooks fragment from a single config scope (user or project), for
   * the settings page read-only hooks view. Hooks come from settings.json
   * (user: ~/.wave/settings.json; project: .wave/settings.json +
   * settings.local.json merged, append per event).
   */
  private async getHooksConfig(
    scope: "user" | "project" | undefined,
    workdir?: string,
    sessionId?: string,
  ): Promise<{ hooks: PartialHookConfiguration | undefined }> {
    const resolvedScope = scope ?? "user";

    if (resolvedScope === "user") {
      const config = loadWaveConfigFromFile(getUserConfigPaths()[0]);
      return { hooks: config?.hooks };
    }

    const resolvedWorkdir =
      workdir || this.getSessionWorkdir(sessionId) || process.cwd();
    const [localPath, jsonPath] = getProjectConfigPaths(resolvedWorkdir);
    const hooks: PartialHookConfiguration = {};
    for (const config of [
      loadWaveConfigFromFile(jsonPath),
      loadWaveConfigFromFile(localPath),
    ]) {
      if (!config?.hooks) continue;
      for (const [event, eventConfigs] of Object.entries(config.hooks)) {
        if (!isValidHookEvent(event)) continue;
        hooks[event] = [...(hooks[event] ?? []), ...(eventConfigs ?? [])];
      }
    }
    return { hooks: Object.keys(hooks).length > 0 ? hooks : undefined };
  }

  /**
   * Read the mcpServers fragment from a single config scope (user or project),
   * for the settings page read-only MCP view. MCP servers come from mcp.json
   * (user: ~/.wave/mcp.json; project: <workdir>/.mcp.json). Runtime status
   * (connect/disconnect/tools) is served by the existing getMcpServers RPC.
   */
  private async getMcpConfig(
    scope: "user" | "project" | undefined,
    workdir?: string,
    sessionId?: string,
  ): Promise<{ mcpServers: Record<string, McpServerConfig> }> {
    const resolvedScope = scope ?? "user";

    if (resolvedScope === "user") {
      return {
        mcpServers: this.readMcpServersFile(
          join(homedir(), ".wave", "mcp.json"),
        ),
      };
    }

    const resolvedWorkdir =
      workdir || this.getSessionWorkdir(sessionId) || process.cwd();
    return {
      mcpServers: this.readMcpServersFile(join(resolvedWorkdir, ".mcp.json")),
    };
  }

  private readMcpServersFile(
    filePath: string,
  ): Record<string, McpServerConfig> {
    try {
      if (!existsSync(filePath)) return {};
      const raw = JSON.parse(readFileSync(filePath, "utf-8")) as McpConfig;
      return raw.mcpServers ?? {};
    } catch {
      return {};
    }
  }

  private async setBuiltinPluginEnabled(
    pluginId: string,
    enabled: boolean,
    scope: Scope | undefined,
    workdir?: string,
    sessionId?: string,
  ): Promise<{ enabledPlugins: Record<string, boolean> }> {
    const core = this.getPluginCore(workdir, sessionId);
    const targetScope = scope ?? "project";
    if (enabled) {
      await core.enablePlugin(pluginId, targetScope);
    } else {
      await core.disablePlugin(pluginId, targetScope);
    }
    return { enabledPlugins: core.getMergedEnabledPlugins() };
  }

  private async updatePlugin(
    pluginId: string,
    workdir?: string,
    sessionId?: string,
  ) {
    return this.getPluginCore(workdir, sessionId).updatePlugin(pluginId);
  }

  private async listMarketplaces(workdir?: string, sessionId?: string) {
    return this.getPluginCore(workdir, sessionId).listMarketplaces();
  }

  /**
   * 刷新各已注册市场的检出（不装插件），供「打开插件市场界面」时后台调用
   * （spec 插件市场 A-013 场景 5）。市场级错误在 SDK 内静默记录，宿主侧失败
   * 也不打断界面（场景 9）。
   */
  private async refreshMarketplaces(workdir?: string, sessionId?: string) {
    await this.getPluginCore(workdir, sessionId).refreshMarketplaces();
    return null;
  }

  private async addMarketplace(
    input: string,
    scope?: Scope,
    workdir?: string,
    sessionId?: string,
  ) {
    return this.getPluginCore(workdir, sessionId).addMarketplace(input, scope);
  }

  private async removeMarketplace(
    name: string,
    scope?: Scope,
    workdir?: string,
    sessionId?: string,
  ) {
    await this.getPluginCore(workdir, sessionId).removeMarketplace(name, scope);
    return null;
  }

  private async updateMarketplace(
    name?: string,
    workdir?: string,
    sessionId?: string,
  ) {
    // 这个通道只服务 GUI 的「批量更新插件」按钮：按当前清单升级、不拉检出
    // （清单刷新由打开视图时的 refreshMarketplaces 承担，spec 插件市场 A-013/
    // 场景 14）。
    const updated = await this.getPluginCore(
      workdir,
      sessionId,
    ).updateMarketplacePlugins(name);
    // 实际升级的插件数回给宿主：0 = 该市场已是最新（宿主据此提示，
    // spec 插件市场场景 13）。
    return { updated };
  }

  // ── Callbacks → Notifications ─────────────────────────────────

  private createCallbacks(ctx: SessionContext): AgentCallbacks {
    return {
      onUserMessageAdded: () => {
        const msg = this.findLastUserMessage(ctx.agent);
        if (msg)
          this.emit(
            "userMessageAdded",
            { message: messageForUi(msg) },
            ctx.registeredSessionId,
          );
      },
      onAssistantMessageAdded: (messageId: string) => {
        const msg = ctx.agent?.messages.find((m) => m.id === messageId);
        if (msg)
          this.emit(
            "assistantMessageAdded",
            { message: messageForUi(msg) },
            ctx.registeredSessionId,
          );
      },
      onAssistantMessageDiscarded: (messageId: string) => {
        // A streamed attempt died mid-body and was re-issued without streaming,
        // so its half message is void: tell the host to drop it instead of
        // leaving a partial answer above the real one (spec: 流式响应正文中途
        // 断连时降级为非流式重发).
        this.emit(
          "assistantMessageDiscarded",
          { messageId },
          ctx.registeredSessionId,
        );
      },
      onAssistantContentUpdated: (params) => {
        // Wire carries only the delta; consumers accumulate (spec: 流式通知纯增量负载).
        this.emit(
          "assistantContentUpdated",
          remoteWire.assistantContentUpdated(params),
          ctx.registeredSessionId,
        );
      },
      onAssistantReasoningUpdated: (params) => {
        this.emit(
          "assistantReasoningUpdated",
          remoteWire.assistantReasoningUpdated(params),
          ctx.registeredSessionId,
        );
      },
      onToolBlockUpdated: (params) => {
        // Streaming stages carry only the parametersChunk delta; start/running
        // (one-time snapshots) and end (authoritative full value) keep
        // `parameters` (spec: 流式通知纯增量负载).
        this.emit(
          "toolBlockUpdated",
          remoteWire.toolBlockUpdated(params),
          ctx.registeredSessionId,
        );
      },
      onNoticeAdded: (notice) => {
        this.emit(
          "noticeAdded",
          remoteWire.noticeAdded(notice),
          ctx.registeredSessionId,
        );
      },
      onLoadingChange: (loading: boolean) => {
        this.emit(
          "loadingChange",
          remoteWire.loadingChange(loading, ctx.agent?.latestTotalTokens),
          ctx.registeredSessionId,
        );
      },
      onLatestTotalTokensChange: (tokens: number) => {
        // Batch 2 压缩上下文 button: push the context usage percentage on
        // every token-count change. The SDK fires this on each finished
        // request (fresh total) and on session restore (the persisted total),
        // so the webview button shows real usage without waiting for a turn —
        // aligned with the CLI, which reads the same callback (spec 场景 5/6).
        const max = ctx.agent?.getContextWindow() ?? 0;
        if (max > 0) {
          this.emit(
            "contextUsage",
            remoteWire.contextUsage(tokens, max),
            ctx.registeredSessionId,
          );
        }
      },
      onCommandRunningChange: (running: boolean) => {
        this.emit("commandRunningChange", { running }, ctx.registeredSessionId);
      },
      onQueuedMessagesChange: (messages: QueuedMessage[]) => {
        this.emit(
          "queuedMessagesChange",
          { messages },
          ctx.registeredSessionId,
        );
      },
      onTasksChange: (tasks: Task[]) => {
        this.emit("tasksChange", { tasks }, ctx.registeredSessionId);
      },
      onBackgroundTasksChange: (tasks: BackgroundTask[]) => {
        this.emit(
          "backgroundTasksChange",
          { tasks: toBackgroundTaskSummaries(tasks) },
          ctx.registeredSessionId,
        );
      },
      onSessionIdChange: (newSessionId: string) => {
        const oldSessionId = ctx.registeredSessionId;
        // Emit with the OLD sessionId so the client's router can deliver it
        this.emit("sessionIdChange", { sessionId: newSessionId }, oldSessionId);
        // Update the sessions Map key atomically (single-threaded, no await)
        if (oldSessionId && oldSessionId !== newSessionId) {
          const entry = this.sessions.get(oldSessionId);
          if (entry) {
            this.sessions.delete(oldSessionId);
            this.sessions.set(newSessionId, entry);
          }
        }
        ctx.registeredSessionId = newSessionId;
      },
      onPermissionModeChange: (mode: PermissionMode) => {
        this.emit(
          "permissionModeChange",
          remoteWire.permissionModeChange(mode),
          ctx.registeredSessionId,
        );
      },
      onWorkdirChange: (newCwd: string) => {
        this.emit(
          "workdirChange",
          { workdir: newCwd },
          ctx.registeredSessionId,
        );
      },
      onModPanelUpdate: (payload: ModPanelUpdatePayload) => {
        // The manager is built with the session id known at construction time;
        // a restored session changes it, so the envelope's id wins here.
        this.emit(
          "modPanelUpdate",
          {
            ...payload,
            sessionId: ctx.registeredSessionId ?? payload.sessionId,
          },
          ctx.registeredSessionId,
        );
      },
      // 状态行与提示也是「发生即推送」的一条元信息（spec「状态带、状态行与
      // 提示」）：与 `modPanelUpdate` 同样按会话信封改写 sessionId。
      onModStatus: (payload: ModStatusPayload) => {
        this.emit(
          "modStatusUpdate",
          {
            ...payload,
            sessionId: ctx.registeredSessionId ?? payload.sessionId,
          },
          ctx.registeredSessionId,
        );
      },
      onModToast: (payload: ModToastPayload) => {
        this.emit(
          "modToast",
          {
            ...payload,
            sessionId: ctx.registeredSessionId ?? payload.sessionId,
          },
          ctx.registeredSessionId,
        );
      },
      // 唯一「要宿主作答」的 mod 通道（spec「把草稿填进输入框」）：推一条通知
      // 出去，等宿主回 `modPromptFillResult`，5 秒没有回执按 `{ isFilled: false }`
      // 收口（超时在 Agent 侧，这里只负责把请求送出去）。
      onModPromptFill: (payload: ModPromptFillRequest) => {
        this.emit(
          "modPromptFill",
          {
            ...payload,
            sessionId: ctx.registeredSessionId ?? payload.sessionId,
          },
          ctx.registeredSessionId,
        );
      },
      // 同一条往返的另一头（spec「输入框里现在有什么」）：推 `modPromptRead`
      // 出去，等宿主回 `modPromptReadResult`，3 秒没有回执按空草稿收口。
      onModPromptRead: (payload: ModPromptReadRequest) => {
        this.emit(
          "modPromptRead",
          {
            ...payload,
            sessionId: ctx.registeredSessionId ?? payload.sessionId,
          },
          ctx.registeredSessionId,
        );
      },
      // 摆建议（spec「输入框里的建议与焦点」）：与 `modPromptFill` 同一条往返，
      // 回执是 `modPromptSuggestResult`（超时在 Agent 侧按 `{ isShown: false }`
      // 收口）。
      onModPromptSuggest: (payload: ModPromptSuggestRequest) => {
        this.emit(
          "modPromptSuggest",
          {
            ...payload,
            sessionId: ctx.registeredSessionId ?? payload.sessionId,
          },
          ctx.registeredSessionId,
        );
      },
      // 剪贴板（spec「剪贴板」）：同样是「推出去、等回执」，只是回执带的
      // 是成没成。
      onModCopy: (payload: ModCopyRequest) => {
        this.emit(
          "modCopy",
          {
            ...payload,
            sessionId: ctx.registeredSessionId ?? payload.sessionId,
          },
          ctx.registeredSessionId,
        );
      },
      // 工具行下面那一行（spec「工具行下面的一行」）：只推不拉，与状态行同一
      // 条纪律 —— 宿主没有工具块可贴就忽略这条通知。
      onModNotice: (payload: ModNoticePayload) => {
        this.emit(
          "modNotice",
          {
            ...payload,
            sessionId: ctx.registeredSessionId ?? payload.sessionId,
          },
          ctx.registeredSessionId,
        );
      },
      onWorkspaceRootChange: (workspaceRoot: string) => {
        // EnterWorktree / ExitWorktree only: the conversation now works in
        // another working tree, so the host re-points the surfaces that follow
        // the user's workspace (a Bash `cd` never lands here).
        this.emit(
          "workspaceRootChange",
          { workspaceRoot },
          ctx.registeredSessionId,
        );
      },
      onMcpServersChange: (servers: McpServerStatus[]) => {
        this.emit("mcpServersChange", { servers }, ctx.registeredSessionId);
      },
      onQuotaHeaders: (headers: Record<string, string>) => {
        // 额度响应头（codechat proxy 每次模型调用都发，spec:
        // desktop/desktop-account.md「额度响应头」）：桌面端宿主据此刷新账户卡片的
        // 用量读数，是 60s 轮询删除后的主要刷新源。原样透传 —— 字段解析与映射都
        // 在消费方。不进 remoteWire：远程页不渲染账户卡片。
        this.emit("quotaHeaders", { headers }, ctx.registeredSessionId);
      },
      onNotificationMessageAdded: (params) => {
        // The LAST matching message, not the first: one task can notify more
        // than once under the same task id (a workflow warns about its size
        // mid-run, then notifies again when it finishes), and this callback
        // fires for the message that was just appended — the newest one.
        const matches = (ctx.agent?.messages ?? []).filter(
          (m) =>
            m.role === "user" &&
            m.blocks.some(
              (b) =>
                b.type === "task_notification" &&
                (b as { taskId: string }).taskId === params.taskId,
            ),
        );
        const msg = matches[matches.length - 1];
        this.emit(
          "notificationMessageAdded",
          { ...params, message: msg ? messageForUi(msg) : undefined },
          ctx.registeredSessionId,
        );
      },
      onCompactBlockAdded: (content: string, message?: Message) => {
        this.emit(
          "compactBlockAdded",
          { content, message: message ? messageForUi(message) : undefined },
          ctx.registeredSessionId,
        );
      },
      onCompactionStateChange: (isCompacting: boolean) => {
        this.emit(
          "compactionStateChange",
          { isCompacting },
          ctx.registeredSessionId,
        );
      },
      onCompactionContentUpdate: (content: string) => {
        this.emit(
          "compactionContentUpdate",
          { content },
          ctx.registeredSessionId,
        );
      },
      onPlanFileUpdated: (content: string) => {
        this.emit("planFileUpdated", { content }, ctx.registeredSessionId);
      },
    };
  }

  private findLastUserMessage(agent?: Agent): Message | undefined {
    const userMessages = agent?.messages.filter((m) => m.role === "user") ?? [];
    return userMessages[userMessages.length - 1];
  }

  // ── Utils ─────────────────────────────────────────────────────

  /**
   * The session entry for a request that CHANGES session state. A session whose
   * agent is mid-rebuild (`updateConfig` → `SessionEntry.transitioning`) has no
   * usable agent: its outgoing one is being torn down, so a message injected into
   * it would be lost and a config write would be overwritten by the rebuild's own
   * stored config. Those requests are refused with a retryable error instead.
   * Read-only requests use `requireSessionForRead` and stay available.
   */
  private requireSession(sessionId?: string): SessionEntry {
    const entry = this.requireSessionForRead(sessionId);
    if (entry.transitioning) {
      throw new RpcError(
        PROTOCOL_INTERNAL_ERROR,
        `Session ${sessionId} is being reconfigured (config reload in progress), retry shortly`,
      );
    }
    return entry;
  }

  /**
   * The session entry for a request that only READS. During a rebuild the entry
   * holds the outgoing agent: its messages are this same session's transcript and
   * its config is the pre-reload one, both of which are the best answer available
   * for the few hundred milliseconds the rebuild takes. Refusing reads instead
   * would turn a config reload into a burst of errors in whatever host happens to
   * be polling (`getMcpServers`, `getSlashCommands`, …).
   */
  private requireSessionForRead(sessionId?: string): SessionEntry {
    if (!sessionId) {
      throw new RpcError(
        PROTOCOL_INTERNAL_ERROR,
        "sessionId is required for this request",
      );
    }
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      throw new RpcError(
        PROTOCOL_INTERNAL_ERROR,
        `Session not found: ${sessionId}`,
      );
    }
    return entry;
  }

  private getSessionWorkdir(sessionId?: string): string | undefined {
    if (!sessionId) return undefined;
    return this.sessions.get(sessionId)?.agent.currentWorkdir;
  }
}

// ── Error class for protocol errors ─────────────────────────────

export class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }

  toJsonRpcError(): JsonRpcError {
    return { code: this.code, message: this.message };
  }
}

/**
 * True when the error means the restoreSessionId session cannot be recovered
 * from disk (missing file, corrupt transcript, etc.) — the recovery actions in
 * updateConfig/restoreSession degrade to a fresh session for these. Anything
 * else (config validation, plugin load, …) must surface to the client.
 */
function isSessionRecoveryError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("not found on disk") ||
    message.startsWith("Session not found:")
  );
}

/**
 * `baseURL` → 网关主机名（`api.example.com`）。缺省 / 不可解析一律 null（卡片读
 * 「默认端点」）——这里只做展示，不做任何可用性判断。
 */
function hostOfBaseUrl(baseURL: string | undefined): string | null {
  if (!baseURL) return null;
  try {
    return new URL(baseURL).host || null;
  } catch {
    return null;
  }
}

/** One memory tier as it sits on disk, as the settings editors need it. */
interface MemoryTierSnapshot {
  /** The file actually read (the canonical name, or the legacy fallback). */
  path: string;
  exists: boolean;
  readable: boolean;
  content: string;
  /** Hash of exactly `content`; `null` when there is no text to hash. */
  hash: string | null;
  /** Human-readable reason, present only when `readable` is false. */
  error?: string;
}

/**
 * Resolve the directory a project- or personal-tier memory file belongs to.
 *
 * These files are project-level config, so they anchor to the directory the
 * session was opened in: `sessionWorkdir` (the immutable one). The three
 * candidates differ — `currentWorkdir` follows a Bash `cd`, `workspaceRoot`
 * follows EnterWorktree, and neither answers "which project does this
 * conversation belong to". Reading (or writing) AGENTS.md next to wherever the
 * last `cd` landed would show — and let the settings page overwrite — another
 * project's file.
 */
function requireMemoryWorkdir(
  scope: "project" | "local",
  workdir: string | undefined,
  sessionWorkdir: string | undefined,
): string {
  const resolvedWorkdir = workdir || sessionWorkdir;
  if (!resolvedWorkdir) {
    throw new RpcError(
      PROTOCOL_INVALID_PARAMS,
      scope === "local"
        ? "Local-scope AGENTS.local.md requires a workdir"
        : "Project-scope AGENTS.md requires a workdir",
    );
  }
  return resolvedWorkdir;
}

/**
 * Read precedence for a project- or personal-tier memory file: the canonical
 * name wins, the Claude Code legacy name is the fallback — identical to the
 * SDK's `readProjectMemorySource` / `readLocalMemorySource`, so the editor shows
 * the file the agent itself would load. Writes never fall back: `candidates[0]`
 * is also the canonical write target.
 */
function memoryTierCandidates(
  scope: "project" | "local",
  workdir: string,
): string[] {
  return scope === "local"
    ? [join(workdir, "AGENTS.local.md"), join(workdir, "CLAUDE.local.md")]
    : [join(workdir, "AGENTS.md"), join(workdir, "CLAUDE.md")];
}

/**
 * Read one memory tier off disk, reporting *how* it went instead of collapsing
 * every outcome into a string: "missing" (ENOENT everywhere), "read" (content +
 * hash), or "unreadable" (EACCES / EISDIR / …). The editor needs the difference
 * — a failed read rendered as an empty file means one save wipes the file.
 *
 * A broken candidate falls through to the next one (same shape as the SDK's
 * personal-tier loop): it only decides the answer when no candidate could be
 * read at all. The hash is computed from the very string that is returned, so
 * it never describes a different read of the file.
 */
async function readMemoryTierSnapshot(
  candidates: string[],
): Promise<MemoryTierSnapshot> {
  let failure: { path: string; error: unknown } | undefined;
  for (const filePath of candidates) {
    try {
      const content = await readFile(filePath, "utf-8");
      return {
        path: filePath,
        exists: true,
        readable: true,
        content,
        hash: memoryContentHash(content),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      failure ??= { path: filePath, error };
    }
  }
  if (failure) {
    return {
      path: failure.path,
      // EACCES / EISDIR both mean "something is in the way", which is exactly
      // what has to stay distinct from ENOENT.
      exists: true,
      readable: false,
      content: "",
      hash: null,
      error:
        failure.error instanceof Error
          ? failure.error.message
          : String(failure.error),
    };
  }
  // Nothing exists: answer empty and name the canonical file — reading must not
  // create it (the settings page shows an empty, creatable editor instead).
  return {
    path: candidates[0],
    exists: false,
    readable: true,
    content: "",
    hash: null,
  };
}

/** sha256 of a memory file's text, truncated to 16 hex chars. */
function memoryContentHash(content: string): string {
  return createHash("sha256")
    .update(content, "utf8")
    .digest("hex")
    .slice(0, 16);
}

/**
 * Optimistic-concurrency gate for a memory save.
 *
 * `expectedHash === undefined` means the caller never sent one (a host that
 * predates the check): no comparison at all, so old clients keep saving
 * unguarded (spec 场景 13). `null` means "there was no file when I loaded it";
 * a hex string means "…and it hashed to this".
 *
 * Returns the human-readable reason to refuse the write, or `undefined` when the
 * disk still matches what the editor loaded. `candidates` must be the same list
 * the read used, or a legacy-fallback read would look like a change.
 */
/**
 * Why a save must not proceed. `conflict` means the file changed on disk since
 * the editor read it; `unverifiable` means the current state could not be read
 * at all, so writing would be a blind overwrite. The two report differently:
 * only `conflict` may tell the user that somebody else edited the file.
 */
type MemorySaveGuard =
  | { kind: "conflict"; message: string }
  | { kind: "unverifiable"; message: string }
  | undefined;

async function memorySaveConflict(
  candidates: string[],
  expectedHash: string | null | undefined,
): Promise<MemorySaveGuard> {
  if (expectedHash === undefined) return undefined;
  const snapshot = await readMemoryTierSnapshot(candidates);
  const fileName = basename(snapshot.path);
  if (!snapshot.readable) {
    return {
      kind: "unverifiable",
      message: `${fileName} could not be read to check for outside changes — reload before saving`,
    };
  }
  if (expectedHash === null) {
    return snapshot.exists
      ? {
          kind: "conflict",
          message: `${fileName} was created on disk since you opened it`,
        }
      : undefined;
  }
  if (!snapshot.exists) {
    return {
      kind: "conflict",
      message: `${fileName} was removed on disk since you opened it`,
    };
  }
  return snapshot.hash === expectedHash
    ? undefined
    : {
        kind: "conflict",
        message: `${fileName} was modified on disk since you opened it`,
      };
}

/** Whether `path` exists and is a directory (a missing path simply answers false). */
async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Read the creation-time facts from a session transcript's metadata header —
 * the first line `{"type":"metadata","workdir":...,"createdAt":...,"gitBranch":...}`
 * the SDK writes once at session creation. The header is append-only, so it
 * records where the session was created even after the live working directory
 * drifted (in-session `cd`) or after a daemon restart re-anchored the agent at
 * a client's cwd, and its `gitBranch` records the branch that directory was on
 * at creation. Returns an empty object when the file is missing, legacy (no
 * header), or unreadable. Only the header line is read (transcripts can grow
 * large); a 4KiB read covers any realistic header.
 */
async function readTranscriptHeader(transcriptPath?: string): Promise<{
  workdir?: string;
  gitBranch?: string;
}> {
  if (!transcriptPath) return {};
  try {
    const handle = await open(transcriptPath, "r");
    try {
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead === 0) return {};
      const newline = buffer.indexOf(0x0a);
      const firstLine = buffer
        .subarray(0, newline === -1 ? bytesRead : newline)
        .toString("utf8");
      const header = JSON.parse(firstLine) as {
        type?: string;
        workdir?: unknown;
        gitBranch?: unknown;
      };
      if (header.type !== "metadata") return {};
      return {
        workdir:
          typeof header.workdir === "string" ? header.workdir : undefined,
        gitBranch:
          typeof header.gitBranch === "string" && header.gitBranch
            ? header.gitBranch
            : undefined,
      };
    } finally {
      await handle.close();
    }
  } catch {
    return {};
  }
}
