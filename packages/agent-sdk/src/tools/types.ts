/**
 * Tool plugin interface definitions
 */

import { ChatCompletionFunctionTool } from "openai/resources.js";
import type {
  PermissionMode,
  PermissionCallback,
} from "../types/permissions.js";

import type { SubagentConfiguration } from "../utils/subagentParser.js";
import type { SkillMetadata } from "../types/skills.js";

/**
 * Read state recorded for a file by the Read/Write/Edit tools. Used for
 * staleness detection (see docs/specs/core/fs-tools.md), Read dedup, and the
 * external-change notification (diffing `content` against the disk).
 */
export interface ReadFileStateEntry {
  /** File mtime (ms) observed when this entry was recorded. */
  mtime: number;
  /** sha256 of the content observed when this entry was recorded. */
  hash: string;
  /**
   * Which tool recorded the entry. Read dedups only entries from Read;
   * "changed" is recorded when an external change was observed and reported.
   */
  source: "read" | "edit" | "write" | "changed";
  /**
   * Content observed when this entry was recorded (full reads and writes
   * only). Serves as the diff baseline for the external-change notification.
   */
  content?: string;
  /** Line offset the entry was recorded at; undefined = full read. */
  offset?: number;
  limit?: number;
}

/** Per-session read state keyed by resolved absolute path. */
export type ReadFileState = Map<string, ReadFileStateEntry>;

/** Session context a tool's description may depend on. */
export interface ToolPromptArgs {
  availableSubagents?: SubagentConfiguration[];
  availableSkills?: SkillMetadata[];
  workdir?: string;
  isSubagent?: boolean;
  /**
   * Names of the tools this request declares flat — not the registry: `Grep` and
   * `Glob` stay registered while folded into Bash's shadows.
   *
   * A description that hard-codes a tool name goes stale as soon as that tool is
   * flat only sometimes: `Grep` and `Glob` are flat only while they are the
   * dedicated search tools (spec `core/fs-tools.md`), so the Bash tool's
   * description has to follow the declared set rather than the registry.
   */
  availableTools?: string[];
}

export interface ToolPlugin {
  name: string;
  config: ChatCompletionFunctionTool;
  execute: (
    args: Record<string, unknown>,
    context: ToolContext,
  ) => Promise<ToolResult>;
  formatCompactParams?: (
    params: Record<string, unknown>,
    context: ToolContext,
  ) => string;
  /**
   * Function to provide a prompt to be added to the tool description
   */
  prompt?: (args?: ToolPromptArgs) => string;
  /**
   * Condensed replacement for the description, sent instead of `prompt` while
   * the lean prompt set is on (`leanPrompt` in settings). Same shape as
   * `prompt`, so a description that depends on session context can stay a
   * function. A tool that declares nothing here keeps its full description
   * under lean mode — the fallback is never an empty description.
   */
  leanPrompt?: string | ((args?: ToolPromptArgs) => string);
  /**
   * Whether this tool is safe to run in parallel with other tools.
   * Default (undefined) = true (parallel). Set to false for tools that
   * perform read-modify-write on shared resources (e.g. Edit, Write).
   */
  isConcurrencySafe?: boolean;
  /**
   * This tool's own claim that it should be loaded on demand rather than
   * declared flat. Absent/false is the default: a tool that says nothing stays
   * declared, because deferring it costs a search round-trip the first time it
   * is used.
   *
   * This is only one input to the host-side deferral judgment — see
   * `repl/deferral.ts`. `alwaysLoad` and the non-deferrable list both override
   * it, and an MCP tool never needs to set it (MCP is deferred unconditionally).
   */
  defer?: boolean;
  /**
   * Escape hatch: never load this tool on demand, whatever the other inputs say.
   * The first condition of the deferral judgment, so it also overrides the
   * unconditional MCP rule.
   */
  alwaysLoad?: boolean;
  /**
   * One-line curated phrase describing what this tool is for, weighted above
   * the full description by sandbox `search` scoring.
   *
   * Curated rather than derived: the point is to say the same thing in the words
   * a model would search with, which the full description (written to be read
   * once, in full) usually does not.
   */
  searchHint?: string;
  /**
   * JSON Schema for this tool's `ToolResult.data`, written the same way as the
   * argument `parameters`.
   *
   * The sandbox renders it as the return type of the pooled signature (spec
   * `core/repl-tool.md`「公告分档呈现」): a script that can read the fields off the
   * type writes the next step without a probe call first. Absent means the
   * signature says `unknown` — never `string`, because a text return type would
   * invite the model to call `.split()` on what is actually a plain object.
   */
  outputSchema?: Record<string, unknown>;
}

export interface ToolResult {
  success: boolean;
  /**
   * 工具结果唯一的结构化载荷，形状由各工具在 `tools/resultData/` 里声明，文本由
   * 那里的渲染器从它现场生成（对齐 CC 的「一个 `data` + 每工具渲染器」）。
   *
   * 转录里的分工（issue #3055 阶段 2 · 双写）：`content`（落盘成 `ToolBlock.result`）
   * 是模型当时读到的那份全文，`data` 是同一份结果的结构化骨架 —— 落盘前按工具
   * 剥掉大块载荷（`tools/resultData/strip.ts`）。宿主渲染卡片要的短标量（退出码、
   * 改动行数、artifact title …）就在 `data` 里，与正文同级，没有单独的 `metadata`
   * 子对象（CC 的 `data` 也是平的）。
   */
  data?: unknown;
  content: string;
  error?: string;
  // Short output, used to display summary information in collapsed state
  shortResult?: string;
  // File path for operations that affect files
  filePath?: string;
  // Optional starting line number for file operations
  startLineNumber?: number;
  // Image data, for supporting multimedia content
  images?: Array<{
    data: string; // base64 encoded image data
    mediaType?: string; // Image media type, such as "image/png"
    path?: string; // Local file the image came from, when the tool has one (e.g. Read)
  }>;
  // ID of the background task if the command is running in the background
  backgroundTaskId?: string;
  // True if the user manually backgrounded the command (e.g. via Ctrl-B)
  backgroundedByUser?: boolean;
  // True if the command was auto-backgrounded after exceeding the timeout
  assistantAutoBackgrounded?: boolean;
  // Tool names reached inside a sandboxed call (REPL), in call order with repeats
  // kept. Host-side only, and the only trace a deferred tool's call leaves — see
  // `ToolBlock.nestedToolCalls`.
  nestedToolCalls?: string[];
}

export interface ToolContext {
  abortSignal?: AbortSignal;
  backgroundTaskManager?: import("../managers/backgroundTaskManager.js").BackgroundTaskManager;
  workdir: string;
  /** Tool manager instance, for tools that need to change session tool state */
  toolManager?: import("../managers/toolManager.js").ToolManager;
  /** Permission mode for this tool execution */
  permissionMode?: PermissionMode;
  /** Custom permission callback */
  canUseToolCallback?: PermissionCallback;
  /** Permission manager instance for permission checks */
  permissionManager?: import("../managers/permissionManager.js").PermissionManager;
  /** MCP manager instance for calling MCP tools */
  mcpManager?: import("../managers/mcpManager.js").McpManager;
  /** LSP manager instance for code intelligence */
  lspManager?: import("../types/lsp.js").ILspManager;
  /** Reversion manager instance for file snapshots */
  reversionManager?: import("../managers/reversionManager.js").ReversionManager;
  /** Current message ID for associating snapshots */
  messageId?: string;
  /** Foreground task manager for backgrounding tasks */
  foregroundTaskManager?: import("../types/processes.js").IForegroundTaskManager;
  /**
   * Per-agent ledger of the process groups a shell left behind, so they can be
   * reaped when the session is destroyed (spec core/bash-tools.md「shell 退出后
   * 留下的进程组」). Absent for bare tool invocations with no agent container;
   * Bash then simply does not record.
   */
  shellProcessReaper?: import("../managers/shellProcessReaper.js").ShellProcessReaper;
  /** Task manager instance for task management */
  taskManager: import("../services/taskManager.js").TaskManager;
  /** Subagent manager instance for agent delegation */
  subagentManager?: import("../managers/subagentManager.js").SubagentManager;
  /** Skill manager instance for skill invocation */
  skillManager?: import("../managers/skillManager.js").SkillManager;
  /** Cron manager instance for scheduling tasks */
  cronManager?: import("../managers/cronManager.js").CronManager;
  /** AI manager instance for AI operations */
  aiManager?: import("../managers/aiManager.js").AIManager;
  /** AI service instance for AI operations */
  aiService?: typeof import("../services/aiService.js");
  /** Message manager instance for message operations */
  messageManager?: import("../managers/messageManager.js").MessageManager;
  /** Current session ID */
  sessionId?: string;
  /**
   * The REPL context this call belongs to: one `(session, agent)` pair.
   *
   * Absent means "derive it from `sessionId`", which is right for a caller that is
   * not an agent loop. An agent is one context even across many turns, and a
   * subagent is a different one from its parent — which is why the key is not just
   * the session (see `repl/sessionKey.ts`).
   */
  replSessionKey?: string;
  /** The ID of the current tool call */
  toolCallId?: string;
  /**
   * The tool names this request actually declared to the model (`tools[]`), for
   * the one check that has to happen before a call runs: a `tool_use` naming
   * something not in here is turned away instead of executed
   * (`ToolManager.undeclaredToolResult`, spec `core/repl-tool.md`「开关把核心文件
   * 与 shell 工具也收进 REPL」场景 5).
   *
   * Absent means "this call did not come from a model's `tool_use`" — a host
   * invocation, or a REPL script's second hop (`replRuntime` drops the set when it
   * builds a script's context, because what a script reaches is the pool, not
   * `tools[]`). Absent is therefore "no check", never "nothing declared".
   */
  declaredToolNames?: ReadonlySet<string>;
  /** Callback to update the short result of the current tool block */
  onShortResultUpdate?: (shortResult: string) => void;
  /** Limits for file reading operations */
  fileReadingLimits?: {
    maxSizeBytes: number;
    maxTokens: number;
  };
  /** State of files read in the current session for deduplication */
  readFileState?: ReadFileState;
  /** Hook manager instance for executing hooks */
  hookManager?: import("../managers/hookManager.js").HookManager;
  /**
   * OS-level sandbox for Bash (filesystem + network isolation). Absent in
   * contexts that have no agent container (bare tool invocations); Bash then
   * runs unsandboxed exactly as before.
   */
  sandboxManager?: import("../sandbox/SandboxManager.js").SandboxManager;
  /** Callback to notify when the current working directory changes */
  onCwdChange?: (newCwd: string) => void;
  /** Original working directory (before any cd changes) for CWD reset */
  originalWorkdir?: string;
  /** Workflow manager instance for workflow orchestration */
  workflowManager?: import("../managers/workflowManager.js").WorkflowManager;
  /**
   * Plugin-mod dispatcher, for the hooks a tool itself has to run — the Agent
   * tool runs `agent.offer` and `agent.spawn` around its own dispatch, since
   * only it knows which type is being offered and what the spawn resolved to.
   */
  modManager?: import("../managers/modManager.js").ModManager;
  /**
   * How many plugins deep this agent was spawned from a mod (`$.agent.spawn`).
   * Depth 1 means "a mod's own subagent": it must not delegate again (spec
   *「派子代理」的深度 1)。0 / unset for the session's own agents.
   */
  modAgentDepth?: number;
  /**
   * 本代理的委派深度：主代理 0，主代理直接派出的子代理 1（spec
   * multi-agent/subagent「子代理嵌套委派」）。到顶时 `Agent` 工具根本不进清单，
   * 这里读到的是兜底用的值。
   */
  agentSpawnDepth?: number;
  /**
   * 本代理的实例 id，只有子代理才有。下一层委派用它把新实例记成「这个代理的
   * 子任务」，而不是主代理的直接子任务。
   */
  agentId?: string;
  /**
   * 本代理是不是一个 fork（继承父会话完整上下文的子代理，spec
   * multi-agent/fork-subagent-tool）。`Agent` 工具据此拒绝「fork 再派
   * fork」：工具仍在它的工具池里（与父的工具清单一致），所以拒绝发生在调用
   * 时，不在清单里。
   */
  forkChild?: boolean;
  /**
   * Per-session merged environment (OS env overlaid with the settings env
   * snapshot) for this session. Tools that spawn subprocesses (Bash, hooks)
   * should merge this on top of `process.env` so settings `env` vars reach
   * the subprocess without polluting other sessions in one stdio process.
   */
  sessionEnv?: Record<string, string>;
  /**
   * Auto-memory directory for this session, or undefined when auto-memory is
   * off. Read uses it to prepend a staleness note to files inside it — leaving
   * it unset is what keeps that note off when the feature is disabled.
   */
  autoMemoryDir?: string;
  /**
   * Per-call gate for a background fork (auto-memory extraction, compaction).
   *
   * A fork has nobody to ask, so its authorization is a list of allowed tools
   * rather than the permission manager: `executeTool` runs this gate before the
   * tool, and a call it refuses comes back as a tool result carrying `message`
   * (never a prompt, never a throw). Set on the fork's own context *and*
   * carried into the calls a script makes from it, which is where the real
   * damage would otherwise happen — one `REPL` call is one gate approval, and
   * the script inside it can reach the whole pool (`replRuntime` derives every
   * call's context from the one it was given).
   *
   * Claude Code states the same rule inside the fork's permission layer: the
   * memory-extraction gate allows `REPL`/`Poll` outright and judges everything
   * else by name and path (`1341-36229B-HPr.js:365`).
   */
  toolCallGate?: ToolCallGate;
}

/** What a {@link ToolContext.toolCallGate} decides for one call. */
export type ToolCallGate = (
  name: string,
  args: Record<string, unknown>,
) =>
  | { allow: true }
  | {
      allow: false;
      /** Handed to the model as the tool result — it must say what *is* allowed. */
      message: string;
    };
