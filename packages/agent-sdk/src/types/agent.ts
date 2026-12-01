import type { ClientOptions } from "openai";
import type { QueuedMessage } from "../managers/messageQueue.js";
import type {
  Message,
  Logger,
  PermissionMode,
  PermissionCallback,
  ILspManager,
  PluginConfig,
  BackgroundTask,
  McpServerConfig,
  ConfiguredModel,
  SkillSource,
} from "./index.js";
import type { MessageManagerCallbacks } from "../managers/messageManager.js";
import type { BackgroundTaskManagerCallbacks } from "../managers/backgroundTaskManager.js";
import type { McpManagerCallbacks } from "../managers/mcpManager.js";
import type { SubagentManagerCallbacks } from "../managers/subagentManager.js";
import type { PartialHookConfiguration } from "./configuration.js";
import type { TelemetryConfig } from "./telemetry.js";
import type { HostEntrypoint } from "../constants/telemetry.js";
import type { SessionConsumerKind } from "../services/sessionConsumers.js";
import type { ToolPlugin } from "../tools/types.js";

/**
 * Configuration options for Agent instances
 *
 * IMPORTANT: This interface is used by both Agent constructor and Agent.create()
 * Any changes to this interface must be compatible with both methods.
 */
export interface AgentOptions {
  // Optional configuration with environment fallbacks
  apiKey?: string;
  baseURL?: string;
  /** Wave server URL for SSO authentication (fallback to WAVE_SERVER_URL env var) */
  serverUrl?: string;
  defaultHeaders?: Record<string, string>;
  /** Per-subagent-type headers, merged into defaultHeaders for matching subagents */
  subagentHeaders?: Record<string, Record<string, string>>;
  fetchOptions?: ClientOptions["fetchOptions"];
  fetch?: ClientOptions["fetch"];
  model?: string;
  fastModel?: string;
  /** Vision-capable model used by the builtin vision subagent (resolved from WAVE_VISION_MODEL env var). */
  visionModel?: string;
  /**
   * The model's context window in tokens — the total budget shared by input
   * and output of a single request, not an input-only ceiling. It is the base
   * the auto-compaction threshold derives from (window − summary output
   * reservation − safety buffer) and the denominator of the usage percentage
   * shown in the UI. Nothing validates requests against it directly.
   */
  contextWindow?: number;
  maxTokens?: number;
  /**
   * Per-session override for the inline completion model (defaults to the fast
   * model). The three hosts' settings pages do **not** go through this layer —
   * they write user-level `~/.wave/settings.json`, picked up by the next
   * resolution (same pattern as `autoMemoryEnabled`).
   */
  completionModel?: string;
  /** Per-session override for inline completion. See `completionModel`. */
  completionEnabled?: boolean;
  /**
   * Per-session override for the next-edit suggestion
   * (spec ui/next-edit-suggestion.md). Defaults to off; like completion this is
   * normally set through user-level `~/.wave/settings.json`.
   */
  nextEditEnabled?: boolean;
  /**
   * Preferred language for agent communication, injected verbatim into the
   * system prompt (`# Language\nAlways respond in <value>`). When unset, the
   * resolve chain falls back to `DEFAULT_LANGUAGE` (`zh-CN`).
   */
  language?: string;
  /**
   * Per-session override for auto-memory extraction (程序化会话级覆盖).
   * Takes precedence over settings.json merged config and
   * WAVE_DISABLE_AUTO_MEMORY env; undefined defers to them. 三端设置页的开关
   * **不**经这一层下发——它落用户级 `~/.wave/settings.json`，由实时重载在下一轮
   * 生效（spec core/agent-config.md「设置实时重载」）。
   */
  autoMemoryEnabled?: boolean;
  /**
   * Per-session override for auto-memory extraction frequency (turns). 同
   * `autoMemoryEnabled`：设置页的值不在这一层。
   */
  autoMemoryFrequency?: number;

  // Existing options (preserved)
  callbacks?: AgentCallbacks;
  restoreSessionId?: string;
  continueLastSession?: boolean;
  logger?: Logger;
  /**Add optional initial messages parameter for testing convenience */
  messages?: Message[];
  /**Working directory - if not specified, use process.cwd() */
  workdir?: string;
  /**Optional custom system prompt - if provided, replaces default system prompt */
  systemPrompt?: string;
  /**Permission mode - defaults to "default" */
  permissionMode?: PermissionMode;
  /**Custom permission callback */
  canUseTool?: PermissionCallback;
  /**Whether to use streaming mode for AI responses - defaults to true */
  stream?: boolean;
  /**Optional custom LSP manager - if not provided, a standalone one will be created */
  lspManager?: ILspManager;
  /**Optional local plugins to load */
  plugins?: PluginConfig[];
  /**
   * Optional list of tool names to enable.
   * - undefined: Enable all built-in tools and plugins (default).
   * - []: Disable all tools.
   * - string[]: Enable only the tools with the specified names.
   */
  tools?: string[];
  /**
   * 主 agent 最多发起的模型请求次数（`-p --max-turns`）。到限时回合循环自己停下，
   * `Agent.turnLimitReached` 变成 true，print 层把这次运行报成 `error_max_turns`。
   * 只管主 agent 的循环：子代理各自的上限来自它的定义，父值不透传。
   * undefined = 不限制（默认）。
   */
  maxTurns?: number;
  /**
   * 是否把会话写进转录（`-p --no-session-persistence` 取反）。false 时主转录、
   * 子代理转录、会话元信息一个字节都不落盘，统计仍来自内存。默认 true。
   */
  persistSession?: boolean;
  /**Optional worktree name */
  worktreeName?: string;
  /**Whether this is a newly created worktree */
  isNewWorktree?: boolean;
  /**Whether to watch for skill changes - defaults to true */
  watchSkills?: boolean;
  /**
   * Which skill sources this session loads: `user` (`~/.wave/skills`,
   * `~/.claude/skills`, `~/.agents/skills`) and `project` (`<workdir>` plus
   * every `additionalDirectories` entry). Builtin skills always load and plugin
   * skills follow `--plugin-dir`, so neither is part of this switch.
   * - undefined: both sources on (default).
   * - []: both off.
   */
  skillsSources?: SkillSource[];
  /**
   * 本次会话只保留这些技能（`--skills`，评测用的白名单）：清单、报错体与
   * `Skill` 调用都只认名单里的名字，插件技能写带前缀的 `plugin:name`。
   * - undefined：不限定（默认）。
   * - []：一个都不留。
   *
   * 与 `skillsSources` 正交：先按来源发现，再按名单过滤，**名单压过来源**。
   */
  skillsAllowlist?: string[];
  /**
   * Optional list of tool names to always allow.
   * These rules follow the standard permission rule syntax: `ToolName` or `ToolName(pattern)`.
   */
  allowedTools?: string[];
  /**
   * Optional list of tool names to always disallow.
   * These rules follow the standard permission rule syntax: `ToolName` or `ToolName(pattern)`.
   */
  disallowedTools?: string[];
  /**
   * CLI 聚焦视图（spec `ui/focus-view-cli.md`）：屏幕只留用户自己的消息与模型经
   * `SendUserMessage` 交付的答复正文。只有开启时这个工具才会注册给模型 —— 普通
   * 会话不该多出一条信道，所以它不进 `tools` 白名单，也不读 settings。
   */
  focusView?: boolean;
  /**
   * Optional list of additional directories to include in the Safe Zone
   * for this agent session. These directories are listed in the system
   * prompt and treated as safe for file operations (e.g. in acceptEdits mode).
   */
  additionalDirectories?: string[];
  /**
   * Optional MCP server configs to connect at startup.
   * Overrides .mcp.json for specified server names.
   */
  mcpServers?: Record<string, McpServerConfig>;
  /** Custom tools provided by the SDK user, registered alongside built-in tools */
  customTools?: ToolPlugin[];
  /**
   * Optional hook configuration to inject at creation time.
   * File-based hooks (from config.json/.waverc.json) merge on top of these.
   */
  hooks?: PartialHookConfiguration;
  /**
   * Telemetry overrides for this agent. Mainly the in-process door for dynamic
   * OTLP headers: a host that holds a rotating credential (a per-device token it
   * refreshes itself) passes a `headersProvider`, which no JSON config could
   * carry. The environment (`settings.json`'s `env` block, the managed layer, or
   * the OS environment) wins per key over these.
   */
  telemetry?: Partial<TelemetryConfig>;
  /**
   * Which host entrypoint this session belongs to → the `app.entrypoint`
   * attribute (docs/specs/enterprise/opentelemetry.md「宿主入口标识」).
   *
   * Declared by whoever creates the session. Left unset, records simply carry
   * no entrypoint: we never guess one from the process, because a long-lived
   * daemon hosts sessions created from several front ends at once.
   */
  entrypoint?: HostEntrypoint;
  /**
   * Which surfaces this session actually draws mod trees on (spec
   * `ecosystem/plugin-mods.md`「元素表按端分」). Feeds `$.session.surfaces()`
   * and `$.ui.open()`'s `isPlaced`.
   *
   * Declared, not derived, because the same entrypoint can both draw and not
   * draw: the interactive CLI draws (`["terminal"]`), `wave -p` does not — both
   * report `entrypoint: "cli"`. Left unset, the entrypoint decides
   * (`desktop` → `["desktop"]`, everything else → `[]`).
   */
  renderSurfaces?: readonly import("./mods.js").ModRenderSurface[];
  [key: string]: unknown;
}

export interface AgentCallbacks
  extends MessageManagerCallbacks,
    BackgroundTaskManagerCallbacks,
    McpManagerCallbacks,
    SubagentManagerCallbacks {
  onBackgroundTasksChange?: (tasks: BackgroundTask[]) => void;
  onTasksChange?: (tasks: import("./tasks.js").Task[]) => void;
  onPermissionModeChange?: (mode: PermissionMode) => void;
  /**
   * 会话消费者变了（spec `core/session-consumers.md`）：远控页挂上来或走掉。
   * 基础集在创建时定下，不会经由这里通知。
   */
  onSessionConsumersChange?: (
    consumers: readonly SessionConsumerKind[],
  ) => void;
  onSubagentLatestTotalTokensChange?: (
    subagentId: string,
    tokens: number,
  ) => void;
  onBackgroundCurrentTask?: () => void;
  onModelChange?: (model: string) => void;
  onConfiguredModelsChange?: (models: ConfiguredModel[]) => void;
  onLoadingChange?: (loading: boolean) => void;
  onCommandRunningChange?: (running: boolean) => void;
  onWorkdirChange?: (newCwd: string) => void;
  /**
   * A plugin mod's panel produced a new snapshot (spec
   * `ecosystem/plugin-mods.md`). Full tree, not a delta; `revision` is
   * monotonic and consumers drop anything older than what they already show.
   */
  onModPanelUpdate?: (
    payload: import("./mods.js").ModPanelUpdatePayload,
  ) => void;
  /**
   * A plugin mod set / cleared its line under the composer (`$.ui.status`;
   * spec `ecosystem/plugin-mods.md`「状态带、状态行与提示」). `text: null`
   * clears it. Hosts without such a line leave it unwired.
   */
  onModStatus?: (payload: import("./mods.js").ModStatusPayload) => void;
  /** A plugin mod asked for a transient notice (`$.ui.toast`). */
  onModToast?: (payload: import("./mods.js").ModToastPayload) => void;
  /**
   * A plugin mod wants a draft placed in the surface's composer
   * (`$.prompt.fill`; spec `ecosystem/plugin-mods.md`「把草稿填进输入框」).
   *
   * The one mod channel that asks the surface for an answer: reply with
   * `Agent.resolveModPromptFill(requestId, filled)`. A host that never wires
   * this simply leaves `$.prompt.fill` answering `{ isFilled: false }`.
   */
  onModPromptFill?: (payload: import("./mods.js").ModPromptFillRequest) => void;
  /**
   * A plugin mod wants to read the surface's composer (`$.prompt.read`; spec
   * `ecosystem/plugin-mods.md`「输入框里现在有什么」).
   *
   * Reply with `Agent.resolveModPromptRead(requestId, text, cursor)`. A host
   * that never wires this leaves `$.prompt.read` answering an empty draft.
   */
  onModPromptRead?: (payload: import("./mods.js").ModPromptReadRequest) => void;
  /**
   * A plugin mod wants to put an inline suggestion above the composer
   * (`$.prompt.suggest`; spec `ecosystem/plugin-mods.md`「输入框里的建议与焦点」).
   *
   * Reply with `Agent.resolveModPromptSuggest(requestId, isShown)`. A host that
   * never wires this (the terminal) leaves `$.prompt.suggest` answering
   * `{ isShown: false }`.
   */
  onModPromptSuggest?: (
    payload: import("./mods.js").ModPromptSuggestRequest,
  ) => void;
  /**
   * A plugin mod asked to put text on the clipboard (`$.ui.copy`; spec
   * 「剪贴板」).
   *
   * Reply with `Agent.resolveModCopy(requestId, isCopied, reason?)` — a refusal
   * is an answer, not an error.
   */
  onModCopy?: (payload: import("./mods.js").ModCopyRequest) => void;
  /**
   * A plugin mod wants to repaint one `Raster` without re-running `ui.render`
   * (`$.ui.blit`; spec `ecosystem/plugin-mods.md`「画一张 cell 画布」).
   *
   * Only surfaces that draw a cell canvas ever see this — ModManager refuses
   * `{ deny }` for the others before the callback is reached, so desktop / IDE
   * hosts may leave it unwired. Reply with `Agent.resolveModBlit(blitId,
   * result)`; `{}` means the frame landed, `{ deny }` is a normal answer.
   */
  onModBlit?: (payload: import("./mods.js").ModRasterBlitRequest) => void;
  /**
   * A plugin mod wants one line under a tool call (`$.ui.notice`; spec
   * 「工具行下面的一行」). `text: null` removes it. Hosts without tool blocks
   * leave it unwired.
   */
  onModNotice?: (payload: import("./mods.js").ModNoticePayload) => void;
  /**
   * The session's workspace moved (EnterWorktree / ExitWorktree) — a different
   * event from a Bash `cd`: the conversation now works in another working tree,
   * so the surfaces showing "the project the user is looking at" follow.
   */
  onWorkspaceRootChange?: (workspaceRoot: string) => void;
  onQueuedMessagesChange?: (messages: QueuedMessage[]) => void;
  /** Streaming content from the compaction fork, as a delta of newly produced
   * text (consumers append it; spec: ui/stdio-transport.md「流式通知纯增量负载」
   * 场景 7). Reasoning deltas fall back to this channel when no reasoning
   * callback is provided. */
  onCompactionContentUpdate?: (content: string) => void;
  /** Streaming reasoning from the compaction fork, as a delta. */
  onCompactionReasoningUpdate?: (content: string) => void;
  /**
   * Full content of the plan file right after a successful `Write`/`Edit` of
   * that file (spec: 计划文件更新后刷新计划面板). Hosts use it to refresh an
   * already-open plan panel; it is not emitted for other files.
   */
  onPlanFileUpdated?: (content: string) => void;
  /**
   * 额度响应头（`x-codechat-quota-*`）——**每次模型调用的响应**都会带的一组
   * 读数，成功响应与非 2xx（402 阻断 / 上游 429、5xx）都带。原样透传、不解析：
   * 字段集合由服务端定，语义映射在消费方（spec:
   * docs/specs/desktop/desktop-account.md「额度响应头」）。
   *
   * 只在响应里真的出现这批头时触发；一个头都没有（私有化部署 / 自定义网关）
   * 则一次都不触发，消费方据此不更新、也不额外查询。
   */
  onQuotaHeaders?: (headers: Record<string, string>) => void;
}
