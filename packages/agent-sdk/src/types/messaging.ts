/**
 * Message and communication block types
 * Dependencies: Core (Usage)
 */

import type { Usage } from "./core.js";

export interface Message {
  id: string; // Unique identifier for the message
  role: "user" | "assistant";
  blocks: MessageBlock[];
  timestamp: string; // ISO 8601 timestamp, assigned at creation
  usage?: Usage; // Usage data for this message's AI operation (assistant messages only)
  additionalFields?: Record<string, unknown>; // Additional metadata from AI responses
  isMeta?: boolean; // Whether the message is a meta message (hidden from UI)
  /**
   * 这一行**开启新的一段**：界面把进行态的计时与计量从它之后重新起算
   * （spec ui/focus-view.md 场景 3）。
   *
   * 只打在「本来就要新起一轮」的注入行上 —— 后台任务 / 子代理完成的通知在轮末
   * 被 drain、这一轮已经收尾后在空闲期唤醒（agent 的队列出口）、以及 Stop 钩子
   * 要求续跑时注入的上下文。轮中 drain 的通知（模型这一轮还会继续请求）不打：
   * 那一轮从头到尾是一段。段起点是运行时给的事实、随消息流一起保存，所以宿主
   * 不需要靠 isStreaming 的边沿去猜，刷新 / 重挂载后也不会退化成整轮口径。
   */
  startsTurn?: boolean;
  /**
   * Opaque `redacted_thinking` payloads of this turn, in order.
   *
   * Kept off `blocks` on purpose: a redacted block carries no text, so as a
   * block it would render an empty thinking row, and the user is not meant to
   * see anything at all. It still has to travel back verbatim with the next
   * request (spec core/anthropic-messages-api.md 场景「redacted_thinking」).
   */
  redactedThinking?: string[];
}

export type MessageBlock =
  | TextBlock
  | NoticeBlock
  | ToolBlock
  | ImageBlock
  | CompactBlock
  | ReasoningBlock
  | FileHistoryBlock
  | TaskNotificationBlock;

/**
 * A line for the human reading the conversation, never sent to the model.
 *
 * One block type covers every "tell the user, not the model" line, and
 * `level` carries the severity — the same shape Claude Code uses for its
 * system messages (`{ type: 'system', level }`). Severity is an attribute
 * here, not a type: turning it into `warn` / `error` block types would make
 * every consumer switch on the same axis twice.
 *
 * - `error` — the turn failed (API error, thrown exception). Rendered in red.
 * - `warning` — reserved; nothing produces it yet.
 * - `info` — status narration a hook wants the user to see, e.g. a loop's
 *   `systemMessage` ("🔄 第 3 轮", "循环已到上限").
 *
 * `convertMessagesForAPI` never reads this block, so nothing here costs
 * context. Two known consequences: `saveSession` only persists *new*
 * messages, so a notice appended to an already-saved message lives in memory
 * only; and the subagent boundary reads `level === 'error'` notices alone
 * (see `agentTool`).
 */
/** Severity of a {@link NoticeBlock}; the only axis consumers switch on. */
export type NoticeLevel = "info" | "warning" | "error";

export interface NoticeBlock {
  type: "notice";
  level: NoticeLevel;
  content: string;
}

/**
 * Who a {@link NoticeBlock} concerns: `"turn"` = the error that ended this
 * turn; `"event"` (or absent) = a non-blocking error the turn continued past.
 *
 * Two caveats:
 * - `"turn"` is set when the error terminated the AI inner loop. A Stop hook's
 *   block may ask the loop to continue, so the turn might not be over yet — and
 *   if the continuation succeeds the host still receives this turn-scoped error
 *   notice. That is the conservative direction and is left as is on purpose.
 * - A user abort (AbortError) ends the turn but is not a failure: its notice
 *   carries no `scope`. (It also arrives after `abortMessage()` has already
 *   dispatched the next queued message synchronously, so a `"turn"` here would
 *   be attributed to that next turn.)
 */
export type NoticeScope = "turn" | "event";

export interface TextBlock {
  type: "text";
  content: string;
  customCommandContent?: string;
  stage?: "streaming" | "end";
}

export interface ToolBlock {
  type: "tool";
  parameters?: string;
  result?: string;
  shortResult?: string; // Add shortResult field
  startLineNumber?: number; // Optional starting line number
  images?: Array<{
    // Add image data support
    data: string; // Base64 encoded image data
    mediaType?: string; // Media type of the image
    path?: string; // Local file the image can be reopened from (source file, or the persisted original)
    /**
     * "original WxH, displayed at …" note added when the image was shrunk on the
     * way into the list (utils/toolImageIngest.ts). Emitted ahead of the image
     * in the request so the model can map coordinates back to the original.
     */
    note?: string;
  }>;
  id?: string;
  name?: string;
  /**
   * 工具结果的结构化本体（`ToolResult.data`），与 `result` **同时**落盘。
   *
   * 两份分工：`result` 是模型当时读到的全文（唯一能发生压缩/恢复的文本来源），
   * `data` 是同一份结果的骨架 —— 落盘前按工具剥掉了大块载荷
   * （`tools/resultData/strip.ts`，对齐 CC 的 `stripForStorage`）：`Read` 的
   * `file.content` / `file.base64`、`Bash` / `PowerShell` 的 `stdout` / `stderr`
   * 是空串，MCP 图片块没有 `data` 键。宿主卡片要的短标量（行数、退出码、mime …）
   * 都还在骨架里。
   *
   * 没有 `data` 的块只剩一种：工具没给结构化结果（只给 `content` 的老形态）。
   * 形状由各工具在 `tools/resultData/` 里声明，宿主必须当作未知结构。
   */
  data?: unknown;
  /**
   * Tool execution stage:
   * - 'start': Tool call initiated (from AI service streaming)
   * - 'streaming': Tool parameters being streamed (from AI service)
   * - 'running': Tool execution in progress (from AI manager)
   * - 'end': Tool execution completed (from AI manager)
   */
  stage: "start" | "streaming" | "running" | "end";
  success?: boolean;
  error?: string | Error;
  compactParams?: string; // Compact parameter display
  parametersChunk?: string; // Incremental parameter updates for streaming
  // ID of the background task if the command is running in the background
  backgroundTaskId?: string;
  // True if the user manually backgrounded the command (e.g. via Ctrl-B)
  backgroundedByUser?: boolean;
  // True if the command was auto-backgrounded after exceeding the timeout
  assistantAutoBackgrounded?: boolean;
  /**
   * The tool names one `REPL` call reached inside the sandbox, in call order and
   * with repeats kept. Host-side only.
   *
   * A deferred tool is callable from the sandbox but absent from `tools[]`, so its
   * calls leave no `tool` block of their own — the names ride on the `REPL` block
   * that carried them. A host-side judgment asking "has the agent called X" must
   * read this rather than the block name (see `docs/specs/core/repl-tool.md`).
   * Never sent to the model: `convertMessagesForAPI` takes only `id`/`result`/
   * `images` off a tool block.
   */
  nestedToolCalls?: string[];
  /**
   * 这一块里**现在**挂着一个可以「转到后台」的前台任务。
   *
   * 判据本来是「块名是不是 shell 族或 Agent」，对 REPL 不够用：脚本里的 `$` 走
   * 的确实是 Bash 工具、也确实登记了前台任务，但它的调用只在 `nestedToolCalls`
   * 里留个名字，没有自己的块 —— 界面上只看得到一个 `REPL` 块。于是「把本轮转到
   * 后台」那颗按钮在命令跑着的时候反而不出现（远控页还没有键盘这条后路）。
   *
   * 所以由真正知道前台任务的那些调用方把这件事写在块上：REPL 运行时在脚本里的
   * shell/Agent 调用进出时置位与清位（`repl/replRuntime.ts`）。宿主只读它，不猜。
   * 落盘不参与判定，重开会话时它随块一起留在历史里，而已结束的块本就不触发按钮。
   */
  backgroundable?: boolean;
  timestamp?: number; // Unix ms, set when tool result is finalized (stage="end")
}

/**
 * An image arriving with a user message. `path` is what the message block
 * keeps: a data URL for paste (bytes live in the block and the transcript) or a
 * file path for images that only exist as a file. `filePath` is the host-side
 * file the same bytes were written to, kept only for `[Image source: <path>]`.
 */
export interface UserImage {
  path: string;
  mimeType: string;
  filePath?: string;
}

export interface ImageBlock {
  type: "image";
  /**
   * What the UI renders: an inline data URL for images whose bytes we keep
   * (webview pastes — the transcript keeps them too, aligned with Claude Code),
   * or a file path for images that only exist as a file (CLI pastes, images a
   * tool pointed at). The remote page's copy blanks these out to keep frames
   * under the relay's budget — the array length and order still drive the
   * `[imageN]` tags in the text block.
   */
  imageUrls?: string[];
  /**
   * Where the same bytes live on the session host (a temp file the CLI wrote),
   * same order as `imageUrls`. The model gets it as `[Image source: <path>]`
   * so a vision subagent can read the file; the UI never needs it.
   */
  imagePaths?: string[];
}

export interface CompactBlock {
  type: "compact";
  content: string;
}

export interface ReasoningBlock {
  type: "reasoning";
  content: string;
  stage?: "streaming" | "end";
  startTime?: number; // Unix ms, set when the first reasoning content arrives
  endTime?: number; // Unix ms, set when stage transitions to "end"
  /**
   * The signature the native Messages API issued for this block. Only set when
   * the model was served by that endpoint (spec
   * core/anthropic-messages-api.md): the endpoint verifies the signature on
   * replay, so it must travel back verbatim with exactly this block's text.
   */
  signature?: string;
  /**
   * `redacted_thinking` payload — opaque, never decoded or rendered, replayed
   * as-is. When set, `content` is empty and `signature` is absent.
   */
  redacted?: string;
}

export interface FileHistoryBlock {
  type: "file_history";
  snapshots: import("./reversion.js").FileSnapshot[];
}

export interface TaskNotificationBlock {
  type: "task_notification";
  taskId: string;
  /**
   * `"hook"` is not a task: it is an async hook with `asyncRewake` that exited
   * with code 2, delivered through this channel because a notification is the
   * only way to reach the model once the turn that launched the hook is over.
   */
  taskType: "shell" | "agent" | "workflow" | "hook";
  /**
   * `"running"` is the one non-terminal member: a task that is still alive can
   * still notify about itself, and a consumer must not read that as "this task
   * is over". Every other value ends the task. (No producer sends it today —
   * the workflow size warning that used to is UI-only now — but the channel
   * keeps the member: a task that reports progress through a notification is a
   * shape consumers have to handle, not a workflow-specific quirk.)
   */
  status: "running" | "completed" | "failed" | "killed" | "aborted";
  summary: string;
  outputFile?: string;
  /**
   * The task's own result payload: a fork subagent's final response, or a
   * workflow script's `return` value (JSON-serialized, truncated past
   * `MAX_RESULT_CHARS_IN_SUMMARY` with a pointer to the full value).
   */
  result?: string;
  /**
   * What the task spent on its own work, rendered as `<usage>`. A fork
   * subagent reports only the turns it ran after the inherited snapshot —
   * inheriting a conversation is not work the subagent did.
   */
  usage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
}
