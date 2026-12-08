import {
  addAssistantMessageToMessages,
  updateToolBlockInMessage,
  addNoticeBlockToMessage,
  addUserMessageToMessages,
  updateUserMessageInMessages,
  removeLastUserMessage,
  addToolBlockToMessageInMessages,
  addNotificationMessageToMessages,
  UserMessageParams,
  type AgentToolBlockUpdateParams,
  type ToolBlockUpdateCallbackParams,
  type AddNotificationMessageParams,
  generateMessageId,
  sliceFromLastCompact,
  withoutPreCompactionUsage,
  firstUserTextOf,
  findFirstUserText,
} from "../utils/messageOperations.js";
import type {
  Message,
  NoticeBlock,
  NoticeScope,
  Usage,
  ToolBlock,
  InvokedSkillRecord,
} from "../types/index.js";
import type { ThinkingBlockData } from "../types/anthropicMessages.js";
import { getLastApiRounds } from "../utils/groupMessagesByApiRound.js";
import { join, isAbsolute, relative, resolve } from "path";
import {
  appendMessages,
  createSession,
  generateSessionId,
  // Aliased: this class exposes a `reAppendSessionMetadata` method of its own.
  reAppendSessionMetadata as reAppendSessionMetadataToFile,
  truncateSession,
  SessionData,
  SESSION_DIR,
} from "../services/session.js";
import { METADATA_REAPPEND_THRESHOLD_BYTES } from "../constants/sessionStorage.js";
import { ChatCompletionMessageFunctionToolCall } from "openai/resources.js";
import type { MemoryRuleManager } from "./MemoryRuleManager.js";
import type { MemoryRule } from "../types/memoryRule.js";
import type { MemoryService } from "../services/memory.js";
import { pathEncoder } from "../utils/pathEncoder.js";
import { estimateTokens } from "../utils/tokenEstimate.js";
import {
  findNestedMemoryFiles,
  type NestedMemoryFile,
} from "../utils/nestedMemory.js";
import { READ_TOOL_NAME } from "../constants/tools.js";
import { MESSAGE_PAGE_SIZE } from "../constants/messageWindow.js";
import { takeTailFromMemory } from "../utils/messageWindow.js";
import type {
  MessageWindow,
  MessageWindowResult,
} from "../types/messageWindow.js";
import type { TranscriptOutlineEntry } from "../types/transcriptOutline.js";
import type { RewindCheckpoint } from "../utils/rewindCheckpoints.js";
import {
  releasePersistFailure,
  reportPersistFailure,
} from "../telemetry/failureEvents.js";
import { entrypointOf } from "../telemetry/entrypoint.js";

import { Container } from "../utils/container.js";
import { toModSessionMessages } from "./modManager.js";
import type { ModManager } from "./modManager.js";
import type { ModSessionAppendDoor, ModSessionMessage } from "../types/mods.js";
// Cap for recentFileReads: content is only consumed by getRecentFileReads
// (top 5 for post-compact restoration), so bound both the entry count and the
// number of entries that keep full content (aligned with Claude Code's
// FileStateCache 100-entry limit). Paths beyond the content cap are kept so
// hasFileBeenRead can still answer for every file read this session.
const RECENT_FILE_READS_CACHE_LIMIT = 100;
const RECENT_FILE_READS_CONTENT_LIMIT = 10;
/**
 * 首屏补齐最多读几轮转录。正常一两轮就填满（与内存尾部重复的保留轮次只在第一轮
 * 出现，去掉后补几条就够）；这道上限只兜底「一整轮全被去重」这种病态情况，
 * 保证首屏读盘次数有界——剩下的留给上翻。
 */
const FIRST_PAGE_FILL_ROUNDS = 4;

export interface MessageManagerCallbacks {
  onSessionIdChange?: (sessionId: string) => void;
  onLatestTotalTokensChange?: (latestTotalTokens: number) => void;
  onUsagesChange?: (usages: Usage[]) => void;
  // Incremental callback
  onUserMessageAdded?: (params: UserMessageParams) => void;
  // MODIFIED: Remove arguments for separation of concerns
  onAssistantMessageAdded?: (messageId: string) => void;
  /**
   * A message that was already handed to the host must be dropped from its
   * incremental view (流式降级：失败尝试的半截消息作废).
   */
  onAssistantMessageDiscarded?: (messageId: string) => void;
  // NEW: Streaming content callback - FR-001: receives chunk delta and stage
  onAssistantContentUpdated?: (params: {
    messageId: string;
    chunk: string;
    stage: "streaming" | "end";
  }) => void;
  // NEW: Streaming reasoning callback
  onAssistantReasoningUpdated?: (params: {
    messageId: string;
    chunk: string;
    stage: "streaming" | "end";
  }) => void;
  onToolBlockUpdated?: (params: ToolBlockUpdateCallbackParams) => void;
  /**
   * A line that belongs to the human, never to the model: an error, or a
   * hook's status narration (`level: "info"`). Hosts append it where the SDK
   * put it — onto the last assistant message — so a host that ignores this
   * callback simply never shows the line. `scope` is present only when the
   * caller passed one: `"turn"` = the error that ended the turn, `"event"` = a
   * non-blocking error the turn continued past.
   */
  onNoticeAdded?: (notice: {
    level: NoticeBlock["level"];
    content: string;
    scope?: NoticeScope;
  }) => void;
  /**
   * Fires after compaction has written its state. `content` is the summary
   * text; `message` is the whole compact message — hosts append it to their
   * own copy of the list and forward it to the webview through the incremental
   * append channel, so compaction never replaces the table on screen. It is
   * optional so existing consumers keep working and a host that gets no
   * message falls back to a `getMessages` pull.
   */
  onCompactBlockAdded?: (content: string, message?: Message) => void;
  onCompactionStateChange?: (isCompacting: boolean) => void;
  // Rewind callbacks
  onShowRewind?: () => void;
  onFileHistoryBlockAdded?: (
    snapshots: import("../types/reversion.js").FileSnapshot[],
  ) => void;
  // Notification callback
  onNotificationMessageAdded?: (params: {
    taskId: string;
    // Derived rather than repeated: the union lives on the block, and a copy
    // here silently excludes any member added there.
    taskType: import("../types/messaging.js").TaskNotificationBlock["taskType"];
    /** `"running"` = still alive, not terminal (see TaskNotificationBlock). */
    status: "running" | "completed" | "failed" | "killed" | "aborted";
    summary: string;
  }) => void;
}

import { logger } from "../utils/globalLogger.js";

export interface MessageManagerOptions {
  callbacks: MessageManagerCallbacks;
  workdir: string;
  sessionType?: "main" | "subagent";
  subagentType?: string;
}

export class MessageManager {
  // Private state properties
  private sessionId: string;
  private messages: Message[];
  private latestTotalTokens: number;
  private workdir: string;
  private encodedWorkdir: string; // Cached encoded workdir
  private callbacks: MessageManagerCallbacks;
  private transcriptPath: string; // Cached transcript path
  /**
   * 会话在盘上的真实路径，**仅当**它不在 `workdir` 对应的 project 目录里时才有值：
   * 跨目录 `wave --restore <id>` 恢复出来的会话，历史来自别的 project 目录，而
   * `workdir` 仍是启动目录。写回、重追加标题、`/rewind` 都用它——按 `workdir`
   * 重算得到的是启动目录下的路径，那里没有这个文件（spec
   * `session-management.md` 验收场景 5）。
   *
   * 普通会话恒为 undefined，路径照旧按 `workdir` + `sessionType` 现算（子代理由
   * `subagent-` 前缀区分，不能拿这里的路径顶替）。
   */
  private foreignTranscriptPath?: string;
  private savedMessageCount: number; // Track how many messages have been saved to prevent duplication
  /**
   * How many messages the thread has in total — not how many the list holds.
   * After a compaction the list is only [summary, ...kept rounds], so its
   * length can no longer answer "how long is this conversation".
   */
  private threadMessageCount = 0;
  /**
   * Body of the thread's first user message; the session list falls back to it
   * when the session has no custom title. Captured as messages stream in
   * (that message is long gone from the list by then).
   */
  private firstUserText?: string;
  private pendingFileReadTriggers: Set<string> = new Set(); // File paths read via Read tool, awaiting rule matching
  private loadedRuleIds: Set<string> = new Set(); // IDs of conditional rules already injected as meta messages
  private pendingNestedMemoryTriggers: Set<string> = new Set(); // Absolute paths read since the last nested-memory scan
  private loadedNestedMemoryPaths: Set<string> = new Set(); // Nested memory files already injected (session-scoped, never evicted)
  private pendingSkillDiscoveryTriggers: Set<string> = new Set(); // Absolute paths operated on since the last subtree-skill scan
  private recentFileReads: Map<string, { content: string; timestamp: number }> =
    new Map(); // Track file read contents
  private invokedSkills: Map<string, InvokedSkillRecord> = new Map(); // Track invoked skills
  private sessionType: "main" | "subagent";
  private subagentType?: string;
  private _usages: Usage[] = [];
  /**
   * This session's user-set title, as last known to this process (set on
   * rename, or recovered from the transcript on resume). It is the fallback
   * `reAppendSessionMetadata` writes back at EOF once the `custom-title` entry
   * has been pushed out of the listing's tail window — at which point the file
   * itself can no longer answer "what was this session called".
   */
  private customTitle?: string;
  /**
   * Bytes appended to the transcript since the title was last re-appended at
   * EOF. Once it reaches `METADATA_REAPPEND_THRESHOLD_BYTES` (half the listing
   * tail window) the title is written again, which is what keeps a *running*
   * session listable from another process — flush points alone only cover
   * sessions that exit, compact or get resumed.
   */
  private bytesSinceMetadataReAppend = 0;
  /**
   * 本次运行写不写转录（容器 token `PersistSession`，来自
   * `--no-session-persistence`）。false 时每条落盘路径都在写之前返回：主转录、
   * 会话文件、EOF 里的标题元信息一样都不写，统计仍来自内存。
   *
   * 放在容器里而不是选项里，是为了让子代理那份 MessageManager 沿父链拿到同一
   * 个值 —— 子代理转录走的是同一个类（spec automation/headless-eval.md
   * 验收场景 4）。
   */
  private persistSession: boolean;

  constructor(
    private container: Container,
    options: MessageManagerOptions,
  ) {
    this.sessionId = generateSessionId();
    this.messages = [];
    this.latestTotalTokens = 0;
    this.workdir = options.workdir;
    this.encodedWorkdir = pathEncoder.encodeSync(this.workdir); // Cache encoded workdir
    this.callbacks = options.callbacks;
    this.savedMessageCount = 0; // Initialize saved message count tracker
    this.sessionType = options.sessionType || "main";
    this.subagentType = options.subagentType;

    this.persistSession = container.get<boolean>("PersistSession") ?? true;

    // Compute and cache the transcript path
    this.transcriptPath = this.computeTranscriptPath();
  }

  private get memoryRuleManager(): MemoryRuleManager | undefined {
    return this.container.has("MemoryRuleManager")
      ? this.container.get<MemoryRuleManager>("MemoryRuleManager")
      : undefined;
  }

  private get memoryService(): MemoryService {
    const service = this.container.get<MemoryService>("MemoryService");
    if (!service) {
      throw new Error("MemoryService not found in container");
    }
    return service;
  }

  // Getter methods
  public getSessionId(): string {
    return this.sessionId;
  }

  public getRootSessionId(): string {
    return this.sessionId;
  }

  public getMessages(): Message[] {
    return [...this.messages];
  }

  /**
   * 用户发过几条 prompt（`$.session.turns()`，spec「会话事实」）。
   *
   * 只数真实输入：工具结果挂在 assistant 消息的 `ToolBlock` 上、系统注入带
   * `isMeta`，两者都不算「用户轮」；`/clear` 清空 `messages` 后自然从 0 重数。
   */
  public countUserTurns(): number {
    return this.messages.filter(
      (message) => message.role === "user" && message.isMeta !== true,
    ).length;
  }

  public getUsages(): Usage[] {
    return [...this._usages];
  }

  public getLatestTotalTokens(): number {
    return this.latestTotalTokens;
  }

  /**
   * Re-point this manager at another working directory (in-session session
   * switch). The encoded workdir and the transcript path are both derived from
   * it, so they must move together with it: otherwise the next append would
   * create a second copy of the same session file under the old project dir.
   */
  public setCurrentWorkdir(workdir: string): void {
    if (this.workdir === workdir) {
      return;
    }
    this.workdir = workdir;
    this.encodedWorkdir = pathEncoder.encodeSync(workdir);
    // Moving to a directory re-derives the transcript path; a file adopted from
    // another project directory does not belong to the new one.
    this.foreignTranscriptPath = undefined;
    this.transcriptPath = this.computeTranscriptPath();
  }

  public getCurrentWorkdir(): string {
    return this.workdir;
  }

  /**
   * Process pending file read triggers: match against conditional rules,
   * return rules not yet loaded (dedup via loadedRuleIds), mark them as loaded.
   * Clears triggers after processing.
   */
  public processTriggeredRules(): MemoryRule[] {
    if (!this.memoryRuleManager || this.pendingFileReadTriggers.size === 0) {
      this.pendingFileReadTriggers.clear();
      return [];
    }
    const filePaths = Array.from(this.pendingFileReadTriggers);
    this.pendingFileReadTriggers.clear();

    const { conditional } =
      this.memoryRuleManager.getActiveRulesSplit(filePaths);
    const newRules = conditional.filter(
      (rule) => !this.loadedRuleIds.has(rule.id),
    );
    for (const rule of newRules) {
      this.loadedRuleIds.add(rule.id);
    }
    return newRules;
  }

  public getSessionDir(): string {
    return SESSION_DIR;
  }

  /**
   * Directory of the project this session works in (`<session root>/<encoded
   * workdir>`). For every session this is also where the transcript lives, but
   * `getTranscriptPath()` — not this — is the authority: a session restored from
   * another project directory keeps writing its own file there while `workdir`
   * (and therefore this directory) stays the launch directory.
   *
   * Anything that belongs to the code being worked on rather than to the
   * machine goes here: the transcript (`computeTranscriptPath`) and the workflow
   * run directories. Keying those off the session ROOT instead made every run
   * visible to every other project on the machine (spec
   * multi-agent/workflow.md「从日志恢复工作流」场景 3).
   */
  public getProjectDir(): string {
    return join(SESSION_DIR, this.encodedWorkdir);
  }

  public getTranscriptPath(): string {
    return this.transcriptPath;
  }

  /**
   * Get combined memory content (project memory + user memory + unconditional rules)
   * Note: conditional rules are handled separately via processTriggeredRules().
   */
  public async getCombinedMemory(): Promise<string> {
    let combined = await this.memoryService.getCombinedMemoryContent(
      this.workdir,
    );

    if (this.memoryRuleManager) {
      const { unconditional } = this.memoryRuleManager.getActiveRulesSplit([]);
      if (unconditional.length > 0) {
        combined += "\n\n";
        combined += unconditional.map((r) => r.content).join("\n\n");
      }
    }

    return combined;
  }

  /**
   * Get memory content for message-array injection:
   * - prependContent: AGENTS.md + user memory + unconditional rules (for head injection)
   * Conditional rules are handled separately via processTriggeredRules().
   */
  public async getMemoryForInjection(): Promise<{
    prependContent: string;
  }> {
    const baseMemory = await this.memoryService.getCombinedMemoryContent(
      this.workdir,
    );

    let prependContent = baseMemory;

    if (this.memoryRuleManager) {
      const { unconditional } = this.memoryRuleManager.getActiveRulesSplit([]);
      if (unconditional.length > 0) {
        prependContent += "\n\n";
        prependContent += unconditional.map((r) => r.content).join("\n\n");
      }
    }

    return { prependContent };
  }

  /**
   * Compute the transcript path using cached encoded workdir
   * Called during construction and when sessionId changes
   */
  private computeTranscriptPath(): string {
    // 跨目录恢复的会话：写回它自己的文件，不在启动目录另建一份同名文件。
    if (this.foreignTranscriptPath) {
      return this.foreignTranscriptPath;
    }
    // All sessions now go in the same directory
    // Session type is determined by metadata, not file path
    return join(this.getProjectDir(), `${this.sessionId}.jsonl`);
  }

  // Setter methods, will trigger callbacks
  public setSessionId(sessionId: string): void {
    if (this.sessionId !== sessionId) {
      this.sessionId = sessionId;
      // Reset saved message count for new session
      this.savedMessageCount = 0;
      // The adopted file belonged to the session we just left.
      this.foreignTranscriptPath = undefined;
      // Recompute transcript path since session ID changed
      this.transcriptPath = this.computeTranscriptPath();

      this.callbacks.onSessionIdChange?.(sessionId);
    }
  }

  /**
   * Create session if needed (async helper)
   */
  private async createSessionIfNeeded(): Promise<void> {
    try {
      await createSession(this.sessionId, this.workdir, this.sessionType);
    } catch (error) {
      logger?.error("Failed to create session:", error);
    }
  }

  /**
   * Record a file path read via the Read tool, to be matched against
   * conditional memory rules before the next AI call.
   *
   * Stored absolute: the match base belongs to the rule (its own project root)
   * and the path may live in a linked worktree, so relativizing here against
   * the session workdir would bake in the wrong base and lose the worktree
   * mapping. `MemoryRuleService` relativizes against the rule's base.
   */
  public triggerFileRead(filePath: string): void {
    this.pendingFileReadTriggers.add(
      isAbsolute(filePath) ? filePath : resolve(this.workdir, filePath),
    );
  }

  /**
   * Record an absolute path whose read may pull in a nested memory file
   * (`AGENTS.md` in one of its ancestor directories). Same coordinate space as
   * `triggerFileRead` (absolute), but a separate set: this one is consumed by
   * the nested walk, which needs the file's ancestor chain.
   */
  public triggerNestedMemory(filePath: string): void {
    this.pendingNestedMemoryTriggers.add(
      isAbsolute(filePath) ? filePath : resolve(this.workdir, filePath),
    );
  }

  /**
   * Record an absolute path the agent just read, wrote or edited, whose ancestor
   * directories may hold subtree skills (`<dir>/.wave/skills`, and its `.claude`
   * / `.agents` siblings).
   *
   * Separate from `triggerFileRead` because the consumers differ: rule matching
   * wants every path including `@`-mentions, while the subtree skill walk wants
   * only paths the agent actually operated on, and needs the ancestor chain
   * (the same split `triggerNestedMemory` makes).
   */
  public triggerSkillDiscovery(filePath: string): void {
    this.pendingSkillDiscoveryTriggers.add(
      isAbsolute(filePath) ? filePath : resolve(this.workdir, filePath),
    );
  }

  /**
   * Take the paths recorded since the last call and clear the set.
   *
   * Resolving them into skill roots (`findNestedSkillRoots`) stays with the
   * caller: that walk is session-scoped filesystem state and belongs next to the
   * skill manager, not in the message manager.
   */
  public consumeSkillDiscoveryTriggers(): string[] {
    if (this.pendingSkillDiscoveryTriggers.size === 0) return [];
    const filePaths = Array.from(this.pendingSkillDiscoveryTriggers);
    this.pendingSkillDiscoveryTriggers.clear();
    return filePaths;
  }

  /**
   * Resolve nested memory files for the paths read since the last call,
   * outermost first. Clears the pending set; dedup is session-scoped via
   * `loadedNestedMemoryPaths`.
   */
  public async collectNestedMemoryFiles(): Promise<NestedMemoryFile[]> {
    if (this.pendingNestedMemoryTriggers.size === 0) return [];

    const filePaths = Array.from(this.pendingNestedMemoryTriggers);
    this.pendingNestedMemoryTriggers.clear();

    const memories: NestedMemoryFile[] = [];
    for (const filePath of filePaths) {
      memories.push(
        ...(await findNestedMemoryFiles(
          filePath,
          this.workdir,
          this.loadedNestedMemoryPaths,
          // A memory file the model already read on its own is in context
          // already — injecting it again would duplicate it in the request.
          (candidate) => this.hasFileBeenRead(candidate),
        )),
      );
    }
    return memories;
  }

  /**
   * Record a file the `Read` tool just returned, with the content it handed back.
   *
   * The ledger is written where the content is still in hand, in the tool itself
   * — the same place Claude Code writes its `readFileState` entry
   * (`0981-6367333B-yU.js:189188`). Scanning finished transcript blocks
   * (`extractFileReadsFromMessage`) alone is enough only while `Read` is a flat
   * tool: with core tools pooled behind `REPL` the block is a `REPL` block and
   * every read a script makes goes unrecorded, which empties post-compact file
   * restoration (`getRecentFileReads`) and the nested-memory dedup
   * (`hasFileBeenRead`).
   */
  public recordFileRead(filePath: string, content: string): void {
    this.recentFileReads.set(filePath, { content, timestamp: Date.now() });
    this.trimRecentFileReads();
  }

  /**
   * Check if a file has been read in this session.
   * Uses recentFileReads Map populated from Read tool execution.
   */
  public hasFileBeenRead(filePath: string): boolean {
    const normalizedPath = isAbsolute(filePath)
      ? relative(this.workdir, filePath)
      : filePath;
    return (
      this.recentFileReads.has(normalizedPath) ||
      this.recentFileReads.has(filePath)
    );
  }

  /**
   * Replace the list.
   *
   * `countLifetime: false` is for the three paths that hand the list its
   * contents wholesale — session restore, compaction and rewind. They set the
   * thread's lifetime totals themselves (restore from the whole transcript,
   * compaction as "everything that was already counted, plus the summary
   * block"), so counting the fold's own survivors again would inflate them.
   */
  public setMessages(
    messages: Message[],
    opts?: { countLifetime?: boolean },
  ): void {
    const oldLength = this.messages.length;
    this.messages = [...messages];
    const added = messages.slice(oldLength);

    // The list is the context: after a compaction it is [summary, ...kept
    // rounds], and that is exactly what the UI shows. The thread's lifetime
    // totals are counted on the way in, because the moment a compaction folds
    // the list those messages are gone from it.
    if (opts?.countLifetime !== false) {
      for (const message of added) {
        this.threadMessageCount += 1;
        this.firstUserText ??= firstUserTextOf(message);
      }
    }

    for (const message of added) {
      this.extractFileReadsFromMessage(message);
      this.extractSkillInvocationsFromMessage(message);
    }

    // Also check if the last message was updated (common for tool blocks)
    if (messages.length > 0 && messages.length === oldLength) {
      this.extractFileReadsFromMessage(messages[messages.length - 1]);
      this.extractSkillInvocationsFromMessage(messages[messages.length - 1]);
    }
  }

  /**
   * ModManager 从容器取（与 `toolManager` / `permissionManager` 同一个口径）。
   *
   * 拿不到不是错误：纯服务调用和测试里没有 agent，也就没有插件要问。
   */
  private get modManager(): ModManager | undefined {
    return this.container.has("ModManager")
      ? this.container.get<ModManager>("ModManager")
      : undefined;
  }

  /**
   * 一条消息真正落进转录之前，过一遍 `session.append`（spec「转录写入前改写」）。
   *
   * 返回 `null` 表示插件丢了这一行（`{ deny: reason }`），caller 不存它 —— 它仍
   * 留在内存里，界面照旧显示。插件抛错 / 超时 / 交回不合形状的东西，一律按
   * **原样**返回：丢一条消息比放过一次改写更坏。
   *
   * 只作用于「还没存下的行」：已经存过的不回头改，恢复会话（`--resume`）不重跑。
   */
  private async rewriteBeforeAppend(message: Message): Promise<Message | null> {
    const modManager = this.modManager;
    if (!modManager) return message;

    // `isMeta` 的行（记忆注入、SessionStart 上下文）不进 `$.session.messages()`，
    // 插件读不到它们，也就不该改它们。
    const projected = toModSessionMessages([message])[0];
    if (!projected) return message;

    let outcome: { message: ModSessionMessage; uuid: string; deny?: string };
    try {
      outcome = await modManager.dispatchSessionAppend(
        projected,
        sessionAppendDoorOf(message),
        this.subagentType,
      );
    } catch (error) {
      logger.warn(
        `[Wave] session.append 钩子失败，消息 ${message.id} 按原样存：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return message;
    }

    if (outcome.deny !== undefined) {
      // reason 已经由 ModManager 记过一条 info；这里只让调用点知道「不存这一行」。
      return null;
    }
    return this.applySessionAppendRewrite(message, projected, outcome.message);
  }

  /**
   * 把插件交回来的文本写回宿主消息，返回真正要落库/留在内存里的那一份。
   *
   * 两边都是 mods 形状，块下标一一对应，所以能逐个比：块数变了、块类型变了、
   * `id` / `role` 变了，都按原样返回并记一条 warn（spec：不允许改身份）。
   *
   * 能落回去的只有 `text` 块的 `text`。工具块的正文改不了：宿主一个 `tool` 块
   * 同时装着调用与结果，而 mods 面是 `tool_use` + `tool_result` 两块 —— 这一处
   * 按 spec 的「粒度是我们的」处理，忽略并记一条 warn。
   *
   * 写回是**原地**的：这一版要活在内存里，后续请求与 `$.session.messages()`
   * 读的才是同一个版本（spec 验收场景 1）。没被改的文本块一个字符都不动，因为
   * mods 面按 `sessionMessageChars` 截断过，照抄回去会把长消息截短。
   */
  private applySessionAppendRewrite(
    message: Message,
    before: ModSessionMessage,
    after: ModSessionMessage,
  ): Message {
    if (after.id !== before.id || after.role !== before.role) {
      logger.warn(
        `[Wave] session.append 改了消息的身份（id/role），按原样存：${message.id}`,
      );
      return message;
    }
    if (after.content.length !== before.content.length) {
      logger.warn(
        `[Wave] session.append 改了块的数量（${before.content.length} → ${after.content.length}），按原样存：${message.id}`,
      );
      return message;
    }

    const textBlocks = message.blocks.filter((block) => block.type === "text");
    const rewrites = new Map<number, string>();
    let textIndex = 0;
    let hasToolRewrite = false;

    for (let index = 0; index < before.content.length; index += 1) {
      const prev = before.content[index]!;
      const next = after.content[index]!;
      if (prev.type !== next.type) {
        logger.warn(
          `[Wave] session.append 把块类型从 ${prev.type} 改成了 ${next.type}，按原样存：${message.id}`,
        );
        return message;
      }
      if (prev.type === "text" && next.type === "text") {
        if (next.text !== prev.text) rewrites.set(textIndex, next.text);
        textIndex += 1;
        continue;
      }
      if (differsDeeply(prev, next)) hasToolRewrite = true;
    }

    if (hasToolRewrite) {
      logger.warn(
        `[Wave] session.append 改了工具块的正文：宿主的一个 tool 块同时装调用与结果，这次改写被忽略（${message.id}）`,
      );
    }

    for (const [slot, text] of rewrites) {
      const block = textBlocks[slot];
      if (block?.type !== "text") continue;
      block.content = text;
    }
    return message;
  }

  /**
   * Save current session
   */
  public async saveSession(): Promise<void> {
    // 不落盘的那一趟：什么都别写，连会话文件都别建（`--no-session-persistence`）。
    // 内存里的消息、用量与统计一概不动 —— 结果信封本来就只读内存。
    if (!this.persistSession) return;
    try {
      // Only save messages that haven't been saved yet
      const unsavedMessages = this.messages.slice(this.savedMessageCount);

      if (unsavedMessages.length === 0) {
        // No new messages to save
        return;
      }

      // CC-aligned lazy materialization: when the session file has not been
      // materialized yet (no saved messages) and every unsaved message is a
      // meta message (isMeta: true, e.g. SessionStart hook context), skip
      // persistence. Persisting meta-only sessions would create "0 tokens /
      // No content" ghost entries in the resume list. The meta messages stay
      // in memory and are flushed together with the first real user/assistant
      // message (matches CC's pendingEntries buffering).
      if (
        this.savedMessageCount === 0 &&
        unsavedMessages.every((m) => m.isMeta)
      ) {
        return;
      }

      // 转录写入前改写（spec「转录写入前改写」）：每一行问一次 `session.append`，
      // 插件可能换掉文本，也可能让这一行根本不存（`{ deny }`）。
      const rowsToPersist: Message[] = [];
      for (const message of unsavedMessages) {
        const rewritten = await this.rewriteBeforeAppend(message);
        if (rewritten) rowsToPersist.push(rewritten);
      }

      // 全被插件丢掉时不建一个只有头的会话文件（与上面 meta-only 同一条纪律）。
      // 它们算「已处理」，否则下次 save 会把同样的事再问一遍。
      if (rowsToPersist.length === 0) {
        this.savedMessageCount = this.messages.length;
        return;
      }

      // Create session if needed (only when we have messages to save)
      if (this.savedMessageCount === 0) {
        // This is the first time saving messages, so create the session
        await this.createSessionIfNeeded();
      }

      // Use JSONL format for new sessions
      const writtenBytes = await appendMessages(
        this.sessionId,
        rowsToPersist,
        this.workdir,
        this.sessionType,
        this.foreignTranscriptPath,
      );

      // Update the saved message count
      this.savedMessageCount = this.messages.length;
      // The transcript is writable again — release the dedup slot so a later
      // relapse is reported instead of staying silent forever.
      releasePersistFailure(this.sessionId);

      // Keep the title within the listing's tail window. Doing it by bytes
      // written (rather than only at flush points) is what makes a session
      // that never exits still listable from another process: at worst the
      // entry sits half a window from EOF, well inside the window a listing
      // reads. The re-append itself is a no-op when the tail already carries
      // the same title (spec `session-management.md` 验收场景 5).
      this.bytesSinceMetadataReAppend += writtenBytes;
      if (
        this.bytesSinceMetadataReAppend >= METADATA_REAPPEND_THRESHOLD_BYTES
      ) {
        await this.reAppendSessionMetadata();
      }
    } catch (error) {
      logger?.error("Failed to save session:", error);
      // A failure the user can feel (messages stop being persisted) that used
      // to exist only in this machine's log file (spec `enterprise/
      // opentelemetry.md`「可感知失败的覆盖」).
      //
      // The workdir reported is the one this write actually used, not the
      // session's opening directory: when the two disagree, that disagreement
      // *is* the failure being diagnosed, so recording the stable one would
      // hide it.
      void reportPersistFailure({
        error,
        sessionId: this.sessionId,
        workdir: this.workdir,
        context: {
          sessionId: this.sessionId,
          workdir: this.workdir,
          entrypoint: entrypointOf(this.container),
        },
      });
    }
  }

  public setlatestTotalTokens(latestTotalTokens: number): void {
    if (this.latestTotalTokens !== latestTotalTokens) {
      this.latestTotalTokens = latestTotalTokens;

      this.callbacks.onLatestTotalTokensChange?.(latestTotalTokens);
    }
  }

  public getCustomTitle(): string | undefined {
    return this.customTitle;
  }

  public setCustomTitle(customTitle: string | undefined): void {
    this.customTitle = customTitle;
    // A rename appends the entry at the current EOF, so the title starts out
    // as close to the end as a re-append could put it.
    this.bytesSinceMetadataReAppend = 0;
  }

  /**
   * Re-append the session's metadata entries at EOF, so they stay inside the
   * tail window the session list reads. Called when the transcript has grown
   * by half a window since the last re-append, and at the flush points where
   * the transcript is about to be read back by another process (exit,
   * compaction, resume, rewind).
   *
   * The counter resets either way: after this call the entry is either freshly
   * written at EOF or already visible in the tail, so both cases are "as close
   * to EOF as it can be".
   */
  public async reAppendSessionMetadata(): Promise<void> {
    this.bytesSinceMetadataReAppend = 0;
    // 不落盘的那一趟连标题元信息都不写：这个函数只在**已有**会话文件上追加，
    // 而那一趟根本没有文件（`--no-session-persistence`）。
    if (!this.persistSession) return;
    try {
      await reAppendSessionMetadataToFile(
        this.sessionId,
        this.workdir,
        this.customTitle,
        this.sessionType,
        this.foreignTranscriptPath,
      );
    } catch (error) {
      logger?.error("Failed to re-append session metadata:", error);
    }
  }

  /**
   * Clear messages
   */
  public clearMessages(): void {
    this.setMessages([]);
    const newSessionId = generateSessionId();
    this.setSessionId(newSessionId);
    this.setlatestTotalTokens(0);
    this.savedMessageCount = 0; // Reset saved message count
    this.threadMessageCount = 0;
    this.firstUserText = undefined;
    // The title belongs to the session that was just abandoned: the new
    // session id starts untitled until the user renames it.
    this.customTitle = undefined;
    this.bytesSinceMetadataReAppend = 0;
  }

  /**
   * Trigger the rewind UI callback
   */
  public triggerShowRewind(): void {
    this.callbacks.onShowRewind?.();
  }

  // Initialize state from session data
  public initializeFromSession(sessionData: SessionData): void {
    this.setSessionId(sessionData.id);
    // A restored session may live in another project directory (cross-directory
    // `wave --restore <id>`): adopt the file the loader actually read, so every
    // later write — messages, the title re-append, `/rewind` — lands in it
    // instead of in a path re-derived from this process's `workdir`. `workdir`
    // itself stays put: the caller keeps working where it started (spec
    // `session-management.md` 验收场景 5).
    //
    // Only recorded when it disagrees with the derived path, so an ordinary
    // restore (the usual case) leaves this session on the plain workdir rule.
    const derivedPath = join(this.getProjectDir(), `${sessionData.id}.jsonl`);
    this.foreignTranscriptPath =
      sessionData.transcriptPath &&
      resolve(sessionData.transcriptPath) !== resolve(derivedPath)
        ? sessionData.transcriptPath
        : undefined;
    this.transcriptPath = this.computeTranscriptPath();
    // List and context are the same thing: the conversation starts at the last
    // compact boundary, so a resumed session shows [summary, ...kept rounds]
    // and the transcript keeps the rest for features that need it.
    // 转录里保留轮次仍带着压缩前那批响应的 usage（切得掉消息，切不掉数字）：
    // 恢复后它们是上下文，那串数就过期了，与折表时一样剥掉。
    this.setMessages(
      withoutPreCompactionUsage(sliceFromLastCompact(sessionData.messages)),
      { countLifetime: false },
    );
    // 载入器已经在扫描时数好了整条线程的条数与首个用户输入（那时压缩前的消息
    // 还在手边）；手工构造的会话数据没有这两项，就按传进来的数组算。
    this.threadMessageCount =
      sessionData.threadMessageCount ?? sessionData.messages.length;
    this.firstUserText =
      sessionData.firstUserText ?? findFirstUserText(sessionData.messages);
    this.setlatestTotalTokens(sessionData.metadata.latestTotalTokens);
    // Recovered by the whole-file scan on load: from here on it is the
    // in-memory fallback that survives the title entry sliding out of the
    // tail window.
    this.customTitle = sessionData.metadata.customTitle;

    // Rebuild loadedRuleIds from persisted meta messages (session restore)
    this.rebuildLoadedRuleIds();

    // Set saved message count to the number of loaded messages since they're already saved
    // This must be done after setSessionId which resets it to 0
    this.savedMessageCount = this.messages.length;
  }

  // Encapsulated message operation functions
  public addUserMessage(params: UserMessageParams): string {
    const id = generateMessageId();
    const newMessages = addUserMessageToMessages({
      messages: this.messages,
      ...params,
      id,
    });
    this.setMessages(newMessages);
    this.callbacks.onUserMessageAdded?.(params);

    // Note: Subagent-specific callbacks are now handled by SubagentManager
    return id;
  }

  /**
   * Append a meta (invisible to the user) user message, unless a user message
   * with exactly this text is already in the conversation.
   *
   * This is the platform-level dedupe Claude Code does for SessionStart
   * `additionalContext` (changelog 2.1.295), so hook authors don't have to
   * care: `resume` appends to a conversation that already holds the copy, so
   * without this the same block piles up once per resume; `compact` folds the
   * list to `[summary, ...kept rounds]`, which drops that copy, so the next
   * injection lands again; changed content is different text, so it refreshes.
   *
   * Judged on the final text that would be written (i.e. after any plugin
   * rewrite), so a plugin replacing the original still dedupes.
   *
   * @returns whether a message was actually appended.
   */
  public addMetaMessageIfAbsent(content: string): boolean {
    const alreadyPresent = this.messages.some(
      (message) =>
        message.role === "user" &&
        message.isMeta === true &&
        message.blocks.some(
          (block) => block.type === "text" && block.content === content,
        ),
    );
    if (alreadyPresent) return false;
    this.addUserMessage({ content, isMeta: true });
    return true;
  }

  /**
   * Update an existing user message by its ID.
   */
  public updateUserMessage(
    id: string,
    params: Partial<UserMessageParams>,
  ): void {
    const newMessages = updateUserMessageInMessages(this.messages, id, params);
    this.setMessages(newMessages);
  }

  public addAssistantMessage(
    content?: string,
    toolCalls?: ChatCompletionMessageFunctionToolCall[],
    usage?: Usage,
    additionalFields?: Record<string, unknown>,
  ): string | undefined {
    const additionalFieldsRecord = additionalFields
      ? Object.fromEntries(
          Object.entries(additionalFields).filter(
            ([, value]) => value !== undefined,
          ),
        )
      : undefined;

    const newMessages = addAssistantMessageToMessages(
      this.messages,
      content,
      toolCalls,
      usage,
      additionalFieldsRecord,
    );
    this.setMessages(newMessages);
    const messageId = this.messages[this.messages.length - 1]?.id;
    this.callbacks.onAssistantMessageAdded?.(messageId);
    return messageId;

    // Note: Subagent-specific callbacks are now handled by SubagentManager
  }

  /**
   * Drop a message from the conversation and from every host's incremental view.
   *
   * Used by the streaming → non-streaming fallback: the assistant message the
   * failed streaming attempt had already streamed into is void, so it is removed
   * by id instead of being finalized with an error block (spec: 流式响应正文
   * 中途断连时降级为非流式重发). Only messages past `savedMessageCount` can be
   * dropped — that prefix is already flushed to the session file, and removing an
   * entry below it would make `saveSession()`'s `slice(savedMessageCount)` skip a
   * live message.
   */
  public discardAssistantMessage(messageId: string | undefined): boolean {
    if (!messageId) return false;
    const index = this.messages.findIndex((m) => m.id === messageId);
    if (index < 0) return false;
    if (index < this.savedMessageCount) {
      logger.warn(
        "Refusing to discard an already-persisted message (streaming fallback)",
        { messageId },
      );
      return false;
    }
    this.messages.splice(index, 1);
    this.callbacks.onAssistantMessageDiscarded?.(messageId);
    return true;
  }

  public mergeAssistantAdditionalFields(
    additionalFields: Record<string, unknown>,
  ): void {
    if (!additionalFields || Object.keys(additionalFields).length === 0) {
      return;
    }

    const newMessages = [...this.messages];
    for (let i = newMessages.length - 1; i >= 0; i--) {
      const message = newMessages[i];
      if (message.role === "assistant") {
        const mergedAdditionalFields = {
          ...(message.additionalFields || {}),
        } as Record<string, unknown>;

        for (const [key, value] of Object.entries(additionalFields)) {
          if (value === undefined) {
            continue;
          }
          mergedAdditionalFields[key] = value;
        }

        if (Object.keys(mergedAdditionalFields).length === 0) {
          return;
        }

        message.additionalFields = mergedAdditionalFields;
        this.setMessages(newMessages);
        return;
      }
    }
  }

  /**
   * Whether an update would move an already-finished tool block backwards.
   *
   * A tool block's stage only ever moves forward (`start` → `streaming` →
   * `running` → `end`), because a block id belongs to exactly one tool call. The
   * one writer that cannot see that is `ToolContext.onShortResultUpdate`: it asks
   * for `stage: "running"` unconditionally, and a background REPL script keeps
   * calling it after the caller already holds the `(dispatched #N)` receipt and
   * its block is closed. `updateToolBlockInMessage` merges field by field and so
   * does every renderer behind `onToolBlockUpdated` (webview
   * `chatReducer.ts` `UPDATE_TOOL_BLOCK`, CLI `applyToolBlockUpdate`), so one late
   * update does not refresh the row — it re-opens a finished one and leaves it
   * spinning in the transcript as well as on screen.
   *
   * `end` is therefore terminal: a later update that names another stage is
   * dropped whole, since the fields it carries describe a moment the block has
   * already moved past.
   */
  private reopensFinishedToolBlock(
    params: AgentToolBlockUpdateParams,
  ): boolean {
    if (params.stage === undefined || params.stage === "end") return false;
    for (let index = this.messages.length - 1; index >= 0; index -= 1) {
      const blocks = this.messages[index].blocks;
      for (let at = blocks.length - 1; at >= 0; at -= 1) {
        const block = blocks[at];
        if (block.type === "tool" && block.id === params.id) {
          return block.stage === "end";
        }
      }
    }
    return false;
  }

  public updateToolBlock(params: AgentToolBlockUpdateParams): void {
    // Finalize any streaming text/reasoning blocks before adding/updating a tool block
    this.finalizeStreamingBlocks();
    if (this.reopensFinishedToolBlock(params)) return;
    const { messages: newMessages, messageId: resolvedMessageId } =
      updateToolBlockInMessage({
        messages: this.messages,
        ...params,
      });
    this.setMessages(newMessages);
    const callbackParams: ToolBlockUpdateCallbackParams = {
      ...params,
      messageId:
        params.messageId ||
        resolvedMessageId ||
        this.messages[this.messages.length - 1]?.id ||
        "",
    };
    this.emitToolBlockUpdated(callbackParams);

    // Note: Subagent-specific callbacks are now handled by SubagentManager
  }

  /**
   * 把工具块更新推给宿主（CLI / stdio 宿主 / 远控页都从这里拿帧）。
   *
   * 这里是**唯一**的推送出口——主代理与子代理各有一个 MessageManager，同一个类，
   * 所以两边的帧都过这一处。宿主只读 `ToolBlock.result`，而它由双写保证：每个
   * `end` 帧都带着模型当时读到的那份全文。
   */
  private emitToolBlockUpdated(params: ToolBlockUpdateCallbackParams): void {
    this.callbacks.onToolBlockUpdated?.(params);
  }

  /**
   * Add a tool block to a specific message by ID.
   */
  public addToolBlockToMessage(
    messageId: string,
    params: Omit<AgentToolBlockUpdateParams, "id">,
  ): string {
    // Finalize any streaming text/reasoning blocks before adding a tool block
    this.finalizeStreamingBlocks();
    const { messages: newMessages, toolBlockId } =
      addToolBlockToMessageInMessages(this.messages, messageId, params);
    this.setMessages(newMessages);
    this.emitToolBlockUpdated({
      ...params,
      id: toolBlockId,
      messageId,
    });
    return toolBlockId;
  }

  public addNoticeBlock(
    content: string,
    level: NoticeBlock["level"],
    scope?: NoticeScope,
  ): void {
    const newMessages = addNoticeBlockToMessage({
      messages: this.messages,
      content,
      level,
    });
    this.setMessages(newMessages);
    // `scope` rides the callback only — the persisted NoticeBlock keeps its
    // shape — and is left out entirely when absent, so a consumer comparing
    // the payload sees no new key.
    this.callbacks.onNoticeAdded?.({
      level,
      content,
      ...(scope === undefined ? {} : { scope }),
    });
  }

  /**
   * Compact messages and update session — append compact message to same file (append-only).
   * After compaction, in-memory messages are [compactMessage, ...lastThreeMessages].
   */
  public async compactMessagesAndUpdateSession(
    compactedContent: string,
    usage?: Usage,
  ): Promise<void> {
    // Get last 2 API rounds to preserve (structurally safe boundary)
    const lastThreeMessages = getLastApiRounds(this.messages, 2);

    // The turn that triggered compaction has already finished streaming, so
    // finalize any still-'streaming' text/reasoning blocks on the preserved
    // last assistant message. Otherwise hosts that pull a full snapshot after
    // compaction (or the loop's own finalizeStreamingBlocks, which no-ops once
    // a plan-mode reminder is appended) would keep showing the streaming dot.
    const lastPreserved = lastThreeMessages[lastThreeMessages.length - 1];
    if (lastPreserved && lastPreserved.role === "assistant") {
      this.finalizeStreamingBlock(lastPreserved, "text");
      this.finalizeStreamingBlock(lastPreserved, "reasoning");
    }

    // Create compacted message
    const compactMessage: Message = {
      id: generateMessageId(),
      role: "assistant",
      blocks: [
        {
          type: "compact",
          content: compactedContent,
        },
      ],
      timestamp: new Date().toISOString(),
      ...(usage && { usage }),
    };

    // Build new message array: keep the compacted message and last messages.
    // 保留轮次带着压缩前那批响应的 usage，折进来时必须剥掉：那串数字量的是已经
    // 折掉的历史，留着会让用量环与下一次的请求前估算都读成「压缩前有多大」，于是
    // 环降不下来、下一次输入又触发一次压缩（spec core/message-compact.md 场景 6）。
    const newMessages: Message[] = [
      compactMessage,
      ...withoutPreCompactionUsage(lastThreeMessages),
    ];

    // APPEND only the compact block to the session file (append-only, like
    // Claude Code). The preserved last API rounds were already written before
    // compaction (saveSession ran at the start), so re-appending them would
    // duplicate those lines in the transcript — the loader relies on each
    // message id appearing exactly once (dedup-skipped, aligned with CC).
    //
    // `session.append` 不问这一行：它不是对话里的一行，宿主形状里是 `compact`
    // 块，mods 面表达不出来（`toModSessionMessages` 会投影成空 content），而
    // 允许插件把它丢掉会让内存里的折叠与转录分家（恢复会话时摘要就没了）。
    // 不落盘的那一趟：压缩块只留在内存里（下面的折叠照做），不碰磁盘。
    if (this.persistSession) {
      const { appendMessages } = await import("../services/session.js");
      await appendMessages(
        this.sessionId,
        [compactMessage],
        this.workdir,
        this.sessionType,
        this.foreignTranscriptPath,
      );
    }

    // Compaction leaves the transcript readable by the next process that
    // lists sessions, so this is a flush point for the metadata entries.
    await this.reAppendSessionMetadata();

    // Update in-memory state: the list folds to [compact, ...last rounds].
    // What the user is looking at does not change here — the hosts append the
    // compact block to their own copy of the list (spec: 压缩不整表替换), so
    // the fold only takes effect on the next reload.
    this.setMessages(newMessages, { countLifetime: false });
    this.savedMessageCount = newMessages.length;
    this.threadMessageCount += 1;
    // 用量环跟着归零（与 /clear 同款）：压缩后的新上下文还没有任何实测 usage，
    // 留着压缩前的总数就是「压缩完仍显示 100%」。下一次真实响应回来会重新填。
    this.setlatestTotalTokens(0);

    // Trim recent file read cache so contents compacted away are released
    this.trimRecentFileReads();

    // Clear and rebuild loaded rule IDs from remaining meta messages
    this.clearLoadedRuleIds();
    this.rebuildLoadedRuleIds();

    // Nested memory has no marker to rebuild from, so the dedup set is dropped
    // outright: compaction may have summarized the injected text away, and
    // re-injecting it on the next read of that subtree beats never showing it
    // again in this session.
    this.loadedNestedMemoryPaths.clear();

    // Trigger compaction callback. The compact message rides along so hosts
    // can append it incrementally (the display stream only gained one message
    // — the API context folding above is invisible to the UI).
    this.callbacks.onCompactBlockAdded?.(compactedContent, compactMessage);
  }

  public addFileHistoryBlock(
    snapshots: import("../types/reversion.js").FileSnapshot[],
  ): void {
    if (snapshots.length === 0) return;

    const lastMessage = this.messages[this.messages.length - 1];
    if (lastMessage && lastMessage.role === "assistant") {
      lastMessage.blocks.push({
        type: "file_history",
        snapshots,
      } as unknown as import("../types/index.js").MessageBlock);
      this.setMessages([...this.messages]);
      this.callbacks.onFileHistoryBlockAdded?.(snapshots);
    }
  }

  public addNotificationMessage(
    params: Omit<AddNotificationMessageParams, "messages">,
  ): void {
    const newMessages = addNotificationMessageToMessages({
      messages: this.messages,
      ...params,
    });
    this.setMessages(newMessages);
    this.callbacks.onNotificationMessageAdded?.({
      taskId: params.taskId,
      taskType: params.taskType,
      status: params.status,
      summary: params.summary,
    });
  }

  /**
   * Rebuild usage array from messages containing usage metadata
   * Called during session restoration to reconstruct usage tracking
   */
  public rebuildUsageFromMessages(messages: Message[], usages?: Usage[]): void {
    if (usages) {
      // 恢复会话时载入器已扫过整条线程：用量统计要覆盖压缩前的对话，而传进来的
      // `messages` 只剩压缩后的尾部，从它推导会漏掉前半截。
      this._usages = [...usages];
    } else {
      this._usages = [];
      messages.forEach((message) => {
        if (message.role === "assistant" && message.usage) {
          this._usages.push(message.usage);
        }
      });
    }
    // Trigger callback after rebuilding usage array
    this.triggerUsageChange();
  }

  /**
   * Add usage data to the tracking array and trigger callbacks
   * @param usage Usage data from AI operations
   */
  public addUsage(usage: Usage): void {
    this._usages.push(usage);
    this.triggerUsageChange();
  }

  /**
   * Trigger usage change callback with all usage data from assistant messages
   */
  public triggerUsageChange(): void {
    this.callbacks.onUsagesChange?.([...this._usages]);
  }

  /**
   * Attach the per-block thinking signatures the response carried.
   *
   * Streaming appends every thinking delta into ONE reasoning block, but the
   * Messages endpoint signs each of its own blocks and verifies those boundaries
   * on replay — so at turn end the single merged block has to be split back into
   * the blocks the endpoint produced, each with its own signature (spec
   * core/anthropic-messages-api.md「signature 全链路」场景 3).
   *
   * The split is exact because the merged content is the concatenation of the
   * blocks' text in order. When it is not — the text was transformed somewhere,
   * or block boundaries moved — the signature cannot be reattached to the right
   * text, and an unsigned block must never be replayed as `thinking`. Leaving the
   * blocks unsigned makes the next request drop them, which is what happens on
   * every OpenAI-compatible endpoint anyway.
   *
   * Redacted blocks are the exception: they arrive with no text at all, so they
   * never came through the stream. They are parked on `Message.redactedThinking`
   * instead of becoming an empty reasoning block, so nothing renders for them,
   * yet the replay still carries them verbatim.
   */
  public attachThinkingSignatures(thinkingBlocks: ThinkingBlockData[]): void {
    if (thinkingBlocks.length === 0) return;
    if (this.messages.length === 0) return;

    const lastMessage = this.messages[this.messages.length - 1];
    if (lastMessage.role !== "assistant") return;

    const redacted = thinkingBlocks
      .filter((entry) => entry.redacted)
      .map((entry) => entry.redacted as string);
    if (redacted.length > 0) {
      lastMessage.redactedThinking = [
        ...(lastMessage.redactedThinking ?? []),
        ...redacted,
      ];
    }

    // Everything below concerns the blocks that did produce visible text.
    const visibleBlocks = thinkingBlocks.filter((entry) => !entry.redacted);
    if (visibleBlocks.length === 0) return;

    const reasoningIndexes: number[] = [];
    lastMessage.blocks.forEach((block, index) => {
      if (block.type === "reasoning") reasoningIndexes.push(index);
    });

    const toReasoningBlock = (
      entry: ThinkingBlockData,
      timing?: { startTime?: number },
    ): {
      type: "reasoning";
      content: string;
      stage: "end";
      startTime?: number;
      endTime?: number;
      signature?: string;
    } => ({
      type: "reasoning",
      content: entry.thinking,
      stage: "end",
      ...(timing?.startTime !== undefined
        ? { startTime: timing.startTime, endTime: Date.now() }
        : {}),
      ...(entry.signature ? { signature: entry.signature } : {}),
    });

    if (reasoningIndexes.length === 0) {
      // Nothing streamed (a non-streamed fallback, or a turn whose thinking was
      // all redacted) yet the turn must be replayed with its blocks intact.
      lastMessage.blocks.push(
        ...(visibleBlocks.map((entry) =>
          toReasoningBlock(entry),
        ) as unknown as Message["blocks"][number][]),
      );
      return;
    }

    const firstIndex = reasoningIndexes[0];
    const firstBlock = lastMessage.blocks[firstIndex];
    const merged =
      firstBlock.type === "reasoning" ? (firstBlock.content ?? "") : "";
    const texts = visibleBlocks.map((entry) => entry.thinking);
    // Streaming concatenates the deltas with no separator; the non-streamed
    // fallback joins the blocks with a newline (parseMessagesResult). Both are
    // the same blocks in the same order, so both are splittable.
    const rejoinableTexts = [texts.join(""), texts.join("\n")];

    const rejoinable =
      reasoningIndexes.length === 1 && rejoinableTexts.includes(merged);

    if (rejoinable) {
      const startTime =
        firstBlock.type === "reasoning" ? firstBlock.startTime : undefined;
      const replacements = visibleBlocks.map((entry, index) =>
        toReasoningBlock(entry, index === 0 ? { startTime } : undefined),
      ) as unknown as Message["blocks"][number][];
      lastMessage.blocks.splice(firstIndex, 1, ...replacements);
      return;
    }

    if (reasoningIndexes.length === 1 && visibleBlocks.length === 1) {
      // One block on each side: the signature belongs to that block even if the
      // text was normalized on the way in.
      const [entry] = visibleBlocks;
      const block = lastMessage.blocks[firstIndex];
      if (block.type !== "reasoning") return;
      lastMessage.blocks[firstIndex] = {
        ...block,
        ...(entry.signature ? { signature: entry.signature } : {}),
      };
      return;
    }

    logger.warn(
      "Thinking block boundaries do not match the merged reasoning block; their signatures cannot be replayed",
      {
        reasoningBlocks: reasoningIndexes.length,
        thinkingBlocks: visibleBlocks.length,
        mergedLength: merged.length,
        rejoinableLengths: rejoinableTexts.map((value) => value.length),
      },
    );
  }

  /**
   * Finalize a streaming block of the given type by setting its stage to "end".
   * Fires the corresponding incremental callback with chunk="" to signal finalization.
   * Returns true if a block was finalized.
   */
  private finalizeStreamingBlock(
    lastMessage: Message,
    type: "text" | "reasoning",
  ): boolean {
    const index = lastMessage.blocks.findIndex(
      (block) =>
        block.type === type &&
        (block as { stage?: string }).stage === "streaming",
    );
    if (index < 0) return false;

    const block = lastMessage.blocks[index] as {
      type: "text" | "reasoning";
      content: string;
      stage?: string;
      startTime?: number;
    };
    if (block.type === "reasoning") {
      lastMessage.blocks[index] = {
        type: "reasoning",
        content: block.content,
        stage: "end" as const,
        startTime: block.startTime,
        endTime: Date.now(),
      };
    } else {
      lastMessage.blocks[index] = {
        type: block.type,
        content: block.content,
        stage: "end" as const,
      };
    }

    // Fire incremental callback to signal finalization
    const callbackParams = {
      messageId: lastMessage.id,
      chunk: "",
      stage: "end" as const,
    };
    if (type === "text") {
      this.callbacks.onAssistantContentUpdated?.(callbackParams);
    } else {
      this.callbacks.onAssistantReasoningUpdated?.(callbackParams);
    }
    return true;
  }

  /**
   * Append a content chunk to the current assistant message during streaming.
   * The caller owns the delta: it passes only the new fragment, so the block is
   * appended in place instead of being replaced by a cumulative snapshot.
   * The non-streaming path also uses this to write the whole content in one call.
   */
  public appendCurrentMessageContent(chunk: string): void {
    if (!chunk) return;
    if (this.messages.length === 0) return;

    const lastMessage = this.messages[this.messages.length - 1];
    if (lastMessage.role !== "assistant") return;

    // Finalize any streaming reasoning blocks before text content arrives
    this.finalizeStreamingBlock(lastMessage, "reasoning");

    const textBlockIndex = lastMessage.blocks.findIndex(
      (block) => block.type === "text",
    );

    if (textBlockIndex >= 0) {
      // Append to the existing text block
      const existingContent =
        (
          lastMessage.blocks[textBlockIndex] as {
            type: "text";
            content: string;
          }
        ).content || "";
      lastMessage.blocks[textBlockIndex] = {
        type: "text",
        content: existingContent + chunk,
        stage: "streaming",
      };
    } else {
      // Add new text block if none exists
      lastMessage.blocks.push({
        type: "text",
        content: chunk,
        stage: "streaming",
      });
    }

    // FR-001: Trigger callbacks with chunk delta and stage
    this.callbacks.onAssistantContentUpdated?.({
      messageId: lastMessage.id,
      chunk,
      stage: "streaming",
    });

    // Note: Subagent-specific callbacks are now handled by SubagentManager
  }

  /**
   * Append a reasoning chunk to the current assistant message during streaming.
   * Same delta-in contract as appendCurrentMessageContent.
   */
  public appendCurrentMessageReasoning(chunk: string): void {
    if (!chunk) return;
    if (this.messages.length === 0) return;

    const lastMessage = this.messages[this.messages.length - 1];
    if (lastMessage.role !== "assistant") return;

    // Finalize any streaming text blocks before reasoning content arrives
    this.finalizeStreamingBlock(lastMessage, "text");

    const reasoningBlockIndex = lastMessage.blocks.findIndex(
      (block) => block.type === "reasoning",
    );

    if (reasoningBlockIndex >= 0) {
      // Append to the existing reasoning block, keeping its start time
      const existingBlock = lastMessage.blocks[reasoningBlockIndex] as {
        type: "reasoning";
        content: string;
        startTime?: number;
      };
      lastMessage.blocks[reasoningBlockIndex] = {
        type: "reasoning",
        content: (existingBlock.content || "") + chunk,
        stage: "streaming",
        startTime: existingBlock.startTime,
      };
    } else {
      // Add new reasoning block if none exists
      lastMessage.blocks.push({
        type: "reasoning",
        content: chunk,
        stage: "streaming",
        startTime: Date.now(),
      });
    }

    // Trigger callbacks with chunk delta and stage
    this.callbacks.onAssistantReasoningUpdated?.({
      messageId: lastMessage.id,
      chunk,
      stage: "streaming",
    });
  }

  /**
   * Finalize streaming text/reasoning blocks by setting their stage to "end".
   * Called when a new block (e.g. tool) is appended during streaming, or when streaming completes.
   * Fires incremental callbacks for each finalized block.
   */
  public finalizeStreamingBlocks(): void {
    if (this.messages.length === 0) return;
    const lastMessage = this.messages[this.messages.length - 1];
    if (lastMessage.role !== "assistant") return;

    this.finalizeStreamingBlock(lastMessage, "text");
    this.finalizeStreamingBlock(lastMessage, "reasoning");
  }

  /**
   * Finalize any tool blocks still in a non-terminal stage (start/streaming/running)
   * by marking them as ended with an error. Called when the AI call is aborted or
   * fails mid-tool-stream so the UI stops showing the "running" spinner.
   * Fires onToolBlockUpdated for each finalized tool block.
   */
  public finalizeAbortedToolBlocks(error?: string): void {
    if (this.messages.length === 0) return;
    const lastMessage = this.messages[this.messages.length - 1];
    if (lastMessage.role !== "assistant") return;

    const errorMessage = error ?? "Tool execution was aborted";
    let finalized = false;

    for (let i = 0; i < lastMessage.blocks.length; i++) {
      const block = lastMessage.blocks[i] as ToolBlock;
      if (block.type !== "tool" || block.stage === "end") continue;

      const timestamp = Date.now();
      lastMessage.blocks[i] = {
        ...block,
        stage: "end",
        success: false,
        error: errorMessage,
        timestamp,
      };
      finalized = true;

      this.emitToolBlockUpdated({
        id: block.id ?? "",
        messageId: lastMessage.id ?? "",
        name: block.name,
        parameters: block.parameters,
        parametersChunk: block.parametersChunk,
        compactParams: block.compactParams,
        stage: "end",
        success: false,
        error: errorMessage,
        backgroundTaskId: block.backgroundTaskId,
        backgroundedByUser: block.backgroundedByUser,
        assistantAutoBackgrounded: block.assistantAutoBackgrounded,
        timestamp,
      });
    }

    if (finalized) {
      this.setMessages([...this.messages]);
    }
  }

  /**
   * Remove the last user message from the conversation
   * Used for hook error handling when the user prompt needs to be erased
   */
  public removeLastUserMessage(): void {
    const newMessages = removeLastUserMessage(this.messages);
    this.setMessages(newMessages);
  }

  public async getFullMessageThread(): Promise<{
    messages: Message[];
    sessionIds: string[];
  }> {
    const { loadFullMessageThread } = await import("../services/session.js");
    return loadFullMessageThread(this.sessionId, this.workdir);
  }

  /**
   * `/rewind` 的检查点表：只投影 `{id, content, index}`，不留整份线程。
   *
   * 选择器要的是「整条线程里哪几条能回滚到」，而以前为了这几个字段把整份消息
   * （含工具结果里的 base64）读进内存数下标。扫一遍转录当场投影，峰值只与这张
   * 小表有关。
   */
  public async getRewindCheckpoints(): Promise<RewindCheckpoint[]> {
    const { loadRewindCheckpoints } = await import("../services/session.js");
    return loadRewindCheckpoints(this.sessionId, this.workdir);
  }

  /** 按 id 找回滚目标的位置与文本，扫转录即可，不读整份线程。 */
  public async findRewindTarget(
    messageId: string,
  ): Promise<{ index: number; content: string } | undefined> {
    const { findRewindTarget } = await import("../services/session.js");
    return findRewindTarget(this.sessionId, this.workdir, messageId);
  }

  /**
   * Answer a `getMessages` request: the whole list, or one page of it.
   *
   * - no parameters → the whole list (internal callers; still = 压缩后的上下文)
   * - `since` → everything appended after that id (remote page catch-up)
   * - `limit` → the newest `limit` (first screen)
   * - `before` → the page just above that id (上翻取更早)
   *
   * 内存里的列表从最近一次压缩开始，压缩之前的历史只在转录里，所以「首屏补齐」
   * 和「上翻」这两件要读盘（`utils/transcriptPage.ts`）。读出来的页**不写回
   * 内存**：它只活在页面那一侧，模型上下文一个字节都不变
   * （spec ui/message-rendering-system.md「内存只装压缩后的上下文，更早的历史
   * 按页从转录取」）。
   *
   * 锚点是消息 id 而不是下标：id 跨压缩边界稳定，所以翻页能连续走过压缩点。
   */
  public async getMessagePage(
    window: MessageWindow,
  ): Promise<MessageWindowResult> {
    const list = this.messages;

    // 大纲点了一条**还没加载**的刻度（spec ui/transcript-outline.md 场景 17）：
    // 从这条往后取一页（含它本身）。锚点还在内存窗口里时直接切内存，省一次读盘；
    // 切出来的页可能落在窗口中间，所以 `hasLater` 要按内存里还剩多少算。
    if (window.from) {
      const limit = window.limit ?? MESSAGE_PAGE_SIZE;
      const at = lastIndexById(list, window.from);
      if (at !== -1) {
        const page = list.slice(at, at + limit);
        return {
          messages: page,
          // 内存列表从最近一次压缩开始，上面通常还有转录里的历史：与上翻取页
          // 一样保守判「还有更早」，让调用方按需再要一次，别把历史判没了。
          hasMore: true,
          hasLater: at + page.length < list.length,
        };
      }
      return this.readOlderPage(window);
    }

    if (window.since) {
      const at = lastIndexById(list, window.since);
      // Anchor gone (compaction / rewind / another session): ask the caller to
      // re-pull instead of answering with an empty list, which would read as
      // "nothing newer".
      if (at === -1) return { messages: [], reset: true };
      return { messages: list.slice(at + 1) };
    }

    if (!window.before && window.limit === undefined) {
      return { messages: [...list] };
    }

    const limit = window.limit ?? MESSAGE_PAGE_SIZE;

    if (!window.before) {
      return this.readFirstPage(limit);
    }

    // 上翻：锚点之上一段先在内存里取（那是刚刚显示过的那部分），不够再接转录。
    const at = lastIndexById(list, window.before);
    if (at === -1) {
      // 锚点不在内存里，说明它已经落在压缩边界之前了：整页从转录读。
      return this.readOlderPage(window);
    }
    const inMemory = takeTailFromMemory(list.slice(0, at), limit);
    if (inMemory.length >= limit) {
      return { messages: inMemory, hasMore: true };
    }
    const older = await this.readOlderPage({
      before: inMemory[0]?.id ?? window.before,
      limit: limit - inMemory.length,
    });
    if (older.anchorLost) {
      return { messages: inMemory, hasMore: false, anchorLost: true };
    }
    return {
      messages: [...older.messages, ...inMemory],
      hasMore: older.hasMore,
      ...(older.truncated ? { truncated: true } : {}),
    };
  }

  /**
   * 从转录读一页更早的（不经过内存）。
   *
   * 读盘期间会话可能已经换掉了（`clearMessages` 换 sessionId、恢复另一个会话）：
   * 那一页属于上一个会话，拼进新列表就是串会话。参考物在同一位置做 revalidation
   * （读完再比一次会话身份），这里用同一个判据：会话变了就按新路径重读一次——
   * 新会话里那个锚点通常已经不存在，于是回 `anchorLost` 让调用方换更早的 id 重试；
   * 重读期间又变了就同样按锚点丢失处理。宁可让宿主多问一次，也不给出一页错会话
   * 的历史。
   */
  private async readOlderPage(
    window: MessageWindow,
  ): Promise<MessageWindowResult> {
    const { readTranscriptPage } = await import("../utils/transcriptPage.js");
    const sessionId = this.sessionId;
    let page = await readTranscriptPage(this.transcriptPath, window);
    if (this.sessionId !== sessionId) {
      // 换过会话了：以当前这条的身份重做一次，仍然变就放弃。
      const retryId = this.sessionId;
      page = await readTranscriptPage(this.transcriptPath, window);
      if (this.sessionId !== retryId) {
        return { messages: [], hasMore: false, anchorLost: true };
      }
    }
    return {
      messages: page.messages,
      hasMore: page.hasMore,
      ...(page.anchorLost ? { anchorLost: true } : {}),
      ...(page.hasLater ? { hasLater: true } : {}),
      ...(page.truncated ? { truncated: true } : {}),
    };
  }

  /**
   * 会话消息大纲的索引（spec ui/transcript-outline.md 场景 16）：整份转录里每一
   * 条带文本用户消息的 id 与文本首段。
   *
   * 与 `readOlderPage` 一样做会话 revalidation：读盘期间会话可能已经被换掉，那份
   * 索引属于上一个会话，发给页面就会把别人的问句画成刻度。变了就按新路径重读一次。
   *
   * 索引**不**掺内存里还没落盘的新消息：那部分由页面把已加载的用户消息并进来
   * （场景 19），SDK 这边只对转录负责。
   */
  public async getTranscriptOutline(): Promise<TranscriptOutlineEntry[]> {
    const { readTranscriptOutline } = await import(
      "../utils/transcriptIndex.js"
    );
    const sessionId = this.sessionId;
    try {
      const items = await readTranscriptOutline(this.transcriptPath);
      if (this.sessionId === sessionId) return items;
      return await readTranscriptOutline(this.transcriptPath);
    } catch {
      // 索引是「尽力而为」：读盘抖动、坏行都不该让大纲变成错误框。页面拿不到
      // 索引时退回到已加载的那一份（场景 20），这里给空数组就是把这条路让出来。
      return [];
    }
  }

  /**
   * 首屏那一页：内存尾部 + 从转录往前补齐到 `limit` 条
   * （spec ui/message-rendering-system.md「首屏按条数填满，压缩边界不截断这一页」）。
   *
   * 「内存尾部一页」只对没压缩过的会话等于最近一页：压缩过的会话内存里只剩摘要块
   * 加保留的轮次，可能只有几条，直接发出去用户就只看到压缩块那一小段。所以不足一
   * 页时继续从转录取更早的，把这页填满——压缩之前的历史因此直接出现在首屏。
   *
   * 三条规矩与上翻一致：
   *
   * - **按 id 去重**：压缩保留的轮次在转录里排在摘要块**之前**，与内存尾部是同一
   *   批消息，不去重就会在摘要块两边各显示一遍。
   * - **页首带 id**：补出来的页首要能当上翻的锚点。
   * - **不写回内存**：补进来的只进这一页，`this.messages` 一个字节都不变（模型上
   *   下文也不变）。
   *
   * 读盘失败或锚点丢失时退回「内存这一页 + 还有更早」：首屏宁可少几条，也不回
   * 空表，剩下的留给上翻再试。
   */
  private async readFirstPage(limit: number): Promise<MessageWindowResult> {
    const list = this.messages;
    const page = takeTailFromMemory(list, limit);
    // 内存比一页长：这一页就是内存尾部，上面肯定还有。
    if (page.length < list.length) return { messages: page, hasMore: true };

    // 内存装得下整份，但「整份」可能只是压缩后的上下文（摘要块 + 保留轮次）。
    const earliest = page[0]?.id;
    if (!earliest) return { messages: page, hasMore: false };

    const seen = new Set(page.map((message) => message.id));
    let older: Message[] = [];
    // 读到截断点之后，「没有更早」只是「读不出来」：把这一位带上，界面才能明说
    // （见 `MessageWindowResult.truncated`）。
    let truncated = false;
    let before = earliest;
    for (let round = 0; round < FIRST_PAGE_FILL_ROUNDS; round++) {
      const room = limit - page.length - older.length;
      // 内存正好装一页（`room === 0`）：这一页不用补，读一条只为回答「还有没有
      // 更早」——不把探到的这条加进页里，页大小仍是 `limit`。
      const probe = room <= 0;
      let read: MessageWindowResult;
      try {
        read = await this.readOlderPage({ before, limit: probe ? 1 : room });
      } catch {
        // 读盘抖动：退回内存这一页，上翻时再试（首屏任何时候都不给空表）。
        return { messages: [...older, ...page], hasMore: true };
      }
      if (read.truncated) truncated = true;
      if (read.anchorLost) {
        // 锚点在转录里找不到（旧会话、被 rewind 裁掉）：按「可能还有」处理——
        // 判成「到顶」这段历史就再也翻不出来，上翻重试还有机会。
        return {
          messages: [...older, ...page],
          hasMore: true,
          ...(truncated ? { truncated: true } : {}),
        };
      }
      if (probe) {
        return {
          messages: [...older, ...page],
          hasMore: read.messages.length > 0,
          ...(truncated ? { truncated: true } : {}),
        };
      }
      if (read.messages.length === 0) {
        // 转录到头了（或读到了截断点），这就是能读到的最早一条。
        return {
          messages: [...older, ...page],
          hasMore: read.hasMore === true,
          ...(truncated ? { truncated: true } : {}),
        };
      }
      // 压缩保留的轮次在转录里排在摘要块之前，与内存尾部重复：按 id 去掉。
      const fresh = read.messages.filter(
        (message) => !message.id || !seen.has(message.id),
      );
      for (const message of fresh) {
        if (message.id) seen.add(message.id);
      }
      older = [...fresh, ...older];
      const next = read.messages[0].id;
      if (
        page.length + older.length >= limit ||
        read.hasMore !== true ||
        !next
      ) {
        // 填满了 / 转录到头了 / 页首没有 id 当锚点了：剩下的交给上翻。
        // 判断「还有更早」用这一趟读页自带的那一位，不另外再扫一遍文件。
        return {
          messages: [...older, ...page],
          hasMore: read.hasMore === true,
          ...(truncated ? { truncated: true } : {}),
        };
      }
      before = next;
    }
    // 轮次上限兜底（正常一两轮就填满）：剩下的留给上翻。
    return {
      messages: [...older, ...page],
      hasMore: true,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  /**
   * What the session list needs: total message count, the first user body
   * (title fallback) and the newest timestamp. The first two are counters —
   * the list starts at the last compaction, so it cannot answer them.
   */
  public getThreadSummary(): {
    messageCount: number;
    firstUserText?: string;
    lastActiveAt?: string;
  } {
    return {
      messageCount: this.threadMessageCount,
      ...(this.firstUserText ? { firstUserText: this.firstUserText } : {}),
      ...(this.messages.length > 0
        ? { lastActiveAt: this.messages[this.messages.length - 1].timestamp }
        : {}),
    };
  }

  /**
   * Truncate history to a specific index and revert file changes.
   *
   * The thread is only scanned, never materialised: the scan splits it into the
   * part that stays (the context after the last compaction boundary) and the
   * part being cut away (whose file snapshots `revertTo` needs), and hands back
   * the two counters a rewind needs afterwards.
   *
   * @param index - The index of the user message to truncate to.
   * @param reversionManager - Optional ReversionManager to handle file rollbacks.
   */
  public async truncateHistory(
    index: number,
    reversionManager?: import("./reversionManager.js").ReversionManager,
  ): Promise<void> {
    const { loadRewindCut } = await import("../services/session.js");
    const cut = await loadRewindCut(
      this.sessionId,
      this.workdir,
      index,
      this.foreignTranscriptPath,
    );

    if (index < 0 || index >= cut.threadMessageCount) {
      throw new Error(`Invalid message index: ${index}`);
    }

    if (reversionManager && cut.removed.length > 0) {
      await reversionManager.revertTo(cut.removed);
    }

    // Keep the first `index` messages on disk. Note the count is the message
    // position, not a file operation: the rewrite walks the file's own lines
    // and carries reserved entries (metadata header, custom-title) over.
    await this.rewriteSessionFile(index);
    // The rewrite drops messages but keeps the reserved entries where they sit,
    // which is not enough for the title: the session list reads only the file's
    // tail window, and a title written early can end up outside it (the
    // rewrite keeps the *first* messages, so the survivors after it are exactly
    // what pushes it away). Re-append it at EOF like the other flush points do.
    await this.reAppendSessionMetadata();
    // The scan already folded the surviving prefix at the last compact boundary,
    // matching what compact and resume put in memory.
    this.setMessages(cut.kept, { countLifetime: false });
    this.threadMessageCount = index;
    this.firstUserText = cut.firstUserText;
    // savedMessageCount tracks in-memory progress, so it must be the folded
    // length. Using the full disk count here would make saveSession's
    // slice(savedMessageCount) empty after a rewind past a compact boundary
    // and silently drop every subsequent message from the session file.
    this.savedMessageCount = this.messages.length;
  }

  /**
   * Drop everything past the first `keepMessageCount` messages from the
   * session file. The rewrite is a filter over the file's own lines, so the
   * metadata header, the user-set title and any other reserved entry survive.
   */
  private async rewriteSessionFile(keepMessageCount: number): Promise<void> {
    try {
      await truncateSession(
        this.sessionId,
        keepMessageCount,
        this.workdir,
        this.sessionType,
        this.foreignTranscriptPath,
      );
    } catch (error) {
      logger?.error("Failed to rewrite session file:", error);
    }
  }

  /**
   * Extract file read contents from tool result blocks in a message.
   *
   * Only a restored transcript needs this scan: a live session records every read
   * in the `Read` tool itself (`recordFileRead`), so a pooled read never lands
   * here — its block is the `REPL` call. Kept for the one source that is only a
   * transcript.
   */
  private extractFileReadsFromMessage(message: Message): void {
    for (const block of message.blocks) {
      // 正文在 `result` 里（`data` 里的 `file.content` 落盘时已剥成空串）。
      const text =
        block.type === "tool" &&
        block.name === READ_TOOL_NAME &&
        block.stage === "end"
          ? block.result
          : undefined;
      if (text && block.type === "tool" && block.parameters) {
        let filePath: string | undefined;
        try {
          const params = JSON.parse(block.parameters) as Record<
            string,
            unknown
          >;
          filePath = params.file_path as string | undefined;
        } catch {
          // Ignore parse errors
        }
        if (filePath) {
          this.recentFileReads.set(filePath, {
            content: text,
            timestamp: Date.now(),
          });
          this.trimRecentFileReads();
        }
      }
    }
  }

  /**
   * Bound recentFileReads growth: evict oldest entries beyond the cache limit
   * and drop content from all but the most recent entries (paths are kept for
   * hasFileBeenRead). Prevents unbounded memory growth in long sessions.
   */
  private trimRecentFileReads(): void {
    if (this.recentFileReads.size > RECENT_FILE_READS_CACHE_LIMIT) {
      const sortedAsc = Array.from(this.recentFileReads.entries()).sort(
        ([, a], [, b]) => a.timestamp - b.timestamp,
      );
      const excess = this.recentFileReads.size - RECENT_FILE_READS_CACHE_LIMIT;
      for (const [path] of sortedAsc.slice(0, excess)) {
        this.recentFileReads.delete(path);
      }
    }

    if (this.recentFileReads.size > RECENT_FILE_READS_CONTENT_LIMIT) {
      const sortedDesc = Array.from(this.recentFileReads.entries()).sort(
        ([, a], [, b]) => b.timestamp - a.timestamp,
      );
      for (const [path, entry] of sortedDesc.slice(
        RECENT_FILE_READS_CONTENT_LIMIT,
      )) {
        this.recentFileReads.set(path, {
          content: "",
          timestamp: entry.timestamp,
        });
      }
    }
  }

  /**
   * Get recent file read contents, sorted by timestamp (newest first).
   * @param maxFiles - Maximum number of files to return
   * @param maxTokensPerFile - Maximum tokens per file (CJK-aware estimation)
   * @returns Array of { path, content } sorted by recency
   */
  public getRecentFileReads(
    maxFiles = 5,
    maxTokensPerFile = 5000,
  ): Array<{ path: string; content: string }> {
    const sorted = Array.from(this.recentFileReads.entries())
      .sort(([, a], [, b]) => b.timestamp - a.timestamp)
      .slice(0, maxFiles);

    const result: Array<{ path: string; content: string }> = [];
    for (const [path, { content }] of sorted) {
      const tokenCount = estimateTokens(content);
      let truncated = content;
      if (tokenCount > maxTokensPerFile) {
        // Truncate proportionally to fit within the token budget
        const ratio = maxTokensPerFile / tokenCount;
        const cutIndex = Math.floor(content.length * ratio);
        truncated = content.slice(0, cutIndex);
      }
      result.push({ path, content: truncated });
    }
    return result;
  }

  /**
   * Extract skill invocations from tool blocks in a message.
   */
  private extractSkillInvocationsFromMessage(message: Message): void {
    for (const block of message.blocks) {
      if (
        block.type === "tool" &&
        block.name === "Skill" &&
        block.stage === "end" &&
        block.parameters
      ) {
        try {
          const params = JSON.parse(block.parameters) as Record<
            string,
            unknown
          >;
          const skillName = params.skill_name as string | undefined;
          if (skillName) {
            this.invokedSkills.set(skillName, {
              skillName,
              timestamp: Date.now(),
              // 模型当时实际看到的那份正文（已替换 ${WAVE_SKILL_DIR} 等占位符、
              // 首行带 `Base directory for this skill:`）——压缩后回灌直接复用它，
              // 不能重新读文件原文（spec core/message-compact 场景 4）。
              // 正是 `result`（双写；`data.content` 落盘时已剥成空串）。
              content: block.result,
              // 内置技能重渲染时要用同一份参数（见 `InvokedSkillRecord.args`）。
              args: typeof params.args === "string" ? params.args : undefined,
            });
          }
        } catch {
          // Ignore parse errors
        }
      }
    }
  }

  /**
   * Get recently invoked skills, sorted by timestamp (newest first).
   * @param maxSkills - Maximum number of skills to return
   * @returns Invoked skill records sorted by recency
   */
  public getInvokedSkills(maxSkills = 10): InvokedSkillRecord[] {
    return Array.from(this.invokedSkills.values())
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, maxSkills);
  }

  /**
   * Clear all invoked skills (e.g., after compaction).
   */
  public clearInvokedSkills(): void {
    this.invokedSkills.clear();
  }

  /**
   * Clear the loaded rule IDs set (e.g., after compaction resets context).
   */
  public clearLoadedRuleIds(): void {
    this.loadedRuleIds.clear();
  }

  /**
   * Rebuild loadedRuleIds from persisted messages (session restore / post-compaction).
   * Scans for <!-- rule: {ruleId} --> markers in user meta message content.
   */
  public rebuildLoadedRuleIds(): void {
    for (const message of this.messages) {
      if (message.role !== "user" || !message.isMeta) continue;
      for (const block of message.blocks) {
        if (block.type === "text") {
          const content = (block as { content: string }).content;
          const match = content.match(/<!-- rule: (.+?) -->/);
          if (match) {
            this.loadedRuleIds.add(match[1]);
          }
        }
      }
    }
  }
}

/** 最后一份同 id 副本的下标（-1 = 不在列表里）。 */
function lastIndexById(list: readonly Message[], id: string): number {
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].id === id) return i;
  }
  return -1;
}

/**
 * 这一行进转录时走的是哪条门（`session.append` 的 `door`，与 CC 的 `doorOf` 同名）。
 *
 * 我们的行只有 user / assistant 两种角色：带工具结果的 user 行是 `tool-result`、
 * 剩下的是用户敲的那句 `prompt`；assistant 一律是 `response`。压缩摘要走
 * `compact` 块、不问这条通道，所以没有 `compaction` 一档。
 *
 * 到这里的 `isMeta` 行已经在 `rewriteBeforeAppend` 里被投影挡掉了（它们不进
 * `$.session.messages()`），所以宿主注入的行没有门 —— CC 那边这种行归
 * `attachment` / `hook-context`，而 `note` 是**插件自己写行**的档（我们没有那个
 * 写入口，见 `ModSessionAppendDoor` 的注释）。
 */
function sessionAppendDoorOf(message: Message): ModSessionAppendDoor {
  if (message.role === "assistant") return "response";
  if (message.blocks.some((block) => block.type === "tool")) {
    return "tool-result";
  }
  return "prompt";
}

/**
 * 两个 mods 块是不是不一样（工具块的改写检测用）。
 *
 * 按值比：插件交回来的 `input` 是它自己的对象，引用永远不会相等。环或
 * `BigInt` 让 `JSON.stringify` 抛错时按「改了」算 —— 这时保守地报一条 warn
 * 比静默放过去安全，反正工具块的改写我们本来就落不回去。
 */
function differsDeeply(a: unknown, b: unknown): boolean {
  if (a === b) return false;
  try {
    return JSON.stringify(a) !== JSON.stringify(b);
  } catch {
    return true;
  }
}
