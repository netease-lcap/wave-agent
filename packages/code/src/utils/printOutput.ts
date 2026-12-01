/**
 * 打印模式的结构化输出（spec: docs/specs/ui/print-mode.md「结构化输出」）。
 *
 * 一个采集器喂三种格式，所以 stdout 上的内容与最后的 result 不可能对不上：
 * - `text`：只在结束时写一格**最终答案**（或失败时的 `Execution error`），运行过程不打印；
 * - `json`：只在结束时写一条 envelope；
 * - `stream-json`：按行写事件流，末行是同构的 result 事件。
 *
 * **payload 语义照 stdio 通知那套**（`remote/remoteNotifications.ts` 的 `remoteWire`）：
 * 内容事件是增量不是累积快照、工具事件不带图片字节、`tool/end` 不带完整工具输出。
 * **信封不复用 JSON-RPC**：`-p` 是单会话一次运行，`method` + 每行重复 sessionId 对管道
 * 是噪音，且 stdio 没有「运行结束」与 usage 事件——那两块换哪个信封都得新造。
 *
 * envelope 骨架对齐 Claude Code 的 `--output-format json`（常用字段同名、错误版同样不带
 * `result` 而带 `errors`），但**数值口径不对齐**：我们给 OpenAI 口径的 token 数
 * （`prompt_tokens` 已含 cache_read，不等于 CC 的 `input_tokens`），也没有价目表，
 * 所以不输出 `total_cost_usd` / `costUSD`，而不是填 0 假装有值。
 */

import type {
  PermissionMode,
  ToolBlockUpdateCallbackParams,
  Usage,
} from "wave-agent-sdk";
import {
  calculateTokenSummary,
  sumUsage,
  type TokenSummary,
  type UsageTotals,
} from "./usageSummary.js";

export type OutputFormat = "text" | "json" | "stream-json";

/** 一次工具调用的序列记录。不带工具输出——一次 `Read` 就够撑爆 stdout。 */
export interface ToolCallRecord {
  id: string;
  name?: string;
  /** 参数对象（JSON 解析结果）；参数不是合法 JSON 时为原始字符串。 */
  input?: unknown;
  success?: boolean;
  error?: string;
}

/**
 * stdout 上的 result envelope。
 *
 * 成功版有 `result`、失败版没有（与 Claude Code 一致）；`errors` 仅在非空时出现，
 * 成功版里它是工具级错误的去处，属于对 CC 的**超集**——按 CC 口径解析的消费方
 * 不会因此读错。
 */
export interface PrintResult {
  type: "result";
  /**
   * `error_max_turns` 是 --max-turns 到限的专用档（与 CC 同名同义）：到限不是
   * 崩溃，但也不能说成成功，所以单独一档而不是并进 `error_during_execution`。
   */
  subtype: "success" | "error_during_execution" | "error_max_turns";
  is_error: boolean;
  /** 循环为什么结束。目前只有 `max_turns` 一档取值，其余情形不出现。 */
  terminal_reason?: "max_turns";
  result?: string;
  session_id: string;
  num_turns: number;
  duration_ms: number;
  usage: UsageTotals;
  model_usage: Record<string, TokenSummary>;
  tool_calls: ToolCallRecord[];
  errors?: string[];
}

/** 首事件 `system/init` 的取值来源：建好 agent 后立刻快照一次。 */
export interface PrintSessionInit {
  sessionId: string;
  model?: string;
  cwd: string;
  permissionMode: PermissionMode;
  tools: string[];
  /** 模型这次真正能看到的技能名单（`--skills` 过滤之后），与 CC 的 init 同形。 */
  skills: string[];
  /** 本次运行会不会写转录；`--no-session-persistence` 时为 false。 */
  persistSession: boolean;
}

export interface PrintResultInput {
  sessionId: string;
  durationMs: number;
  usages: Usage[];
  /** 运行本身失败（建 agent / 发消息抛错），不是工具级失败。 */
  isError?: boolean;
  /** 回合循环撞上 --max-turns 上限停下（`Agent.turnLimitReached`）。 */
  turnLimitReached?: boolean;
  /** 传进来的上限值：到限路径的 `num_turns` 要等于它。 */
  maxTurns?: number;
}

export interface PrintOutputOptions {
  format: OutputFormat;
  /**
   * `--include-partial-messages`：工具一冒头就写 `begin`、参数增量写 `delta`。
   * 关着的时候这两个 subtype 一个都不出现，其余事件与今天逐字段一致。
   */
  includePartialMessages?: boolean;
  /** stdout 写入口，便于单测注入。 */
  write?: (chunk: string) => void;
}

export class PrintOutput {
  readonly format: OutputFormat;
  private readonly writeStdout: (chunk: string) => void;
  private readonly includePartialMessages: boolean;
  /** 已经写过 `begin` 的工具：同一个 id 只报一次「冒头」。 */
  private readonly begunTools = new Set<string>();

  private readonly assistantTexts: string[] = [];
  private readonly toolCalls = new Map<string, ToolCallRecord>();
  private readonly errors: string[] = [];
  private numTurns = 0;
  /**
   * init 之前写出的事件先存这里，`init()` 时先写 init 再按序补上。
   *
   * `Agent.create()` 期间就可能落事件：初始化阶段加的错误块会走
   * `onNoticeAdded`（`level: "error"`）（真机：`-r <非法 session id>` 时 `initializationService`
   * 抛错前先落了一个错误块），而 init 只能等 agent 建好才有 session/model 可报。
   * 不缓冲的话首行会是 error，按首行判类型的消费方就判错了。
   */
  private pendingBeforeInit: string[] = [];
  private initWritten = false;

  constructor(options: PrintOutputOptions) {
    this.format = options.format;
    this.includePartialMessages = options.includePartialMessages ?? false;
    this.writeStdout =
      options.write ?? ((chunk: string) => void process.stdout.write(chunk));
  }

  get structured(): boolean {
    return this.format !== "text";
  }

  /** 首事件（只有 stream-json 有）。必须在创建阶段的输出之后、运行输出之前调用。 */
  init(snapshot: PrintSessionInit): void {
    if (this.format !== "stream-json") return;
    this.initWritten = true;
    this.writeStdout(
      JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: snapshot.sessionId,
        model: snapshot.model,
        cwd: snapshot.cwd,
        permission_mode: snapshot.permissionMode,
        tools: snapshot.tools,
        skills: snapshot.skills,
        persist_session: snapshot.persistSession,
      }) + "\n",
    );
    for (const line of this.pendingBeforeInit) this.writeStdout(line);
    this.pendingBeforeInit = [];
  }

  /**
   * 诊断信息（worktree 提示、加载失败的单行原因）：一律写 stderr。
   *
   * 只有**诊断**会走这条通道——运行过程（推理、工具行、响应标题）一个字都不打印，
   * 与 Claude Code 的 print 模式一致：它既不写 stdout 也不写 stderr。
   */
  diag(text: string): void {
    process.stderr.write(text);
  }

  assistantMessageAdded(): void {
    this.numTurns += 1;
    this.assistantTexts.push("");
  }

  /** 流式降级的半截消息作废：文本与轮次都不计入结果。 */
  assistantMessageDiscarded(): void {
    if (this.assistantTexts.length === 0) return;
    this.assistantTexts.pop();
    this.numTurns -= 1;
  }

  reasoningDelta(messageId: string, delta: string): void {
    if (this.format !== "stream-json" || !delta) return;
    this.writeEvent({
      type: "assistant",
      subtype: "reasoning_delta",
      message_id: messageId,
      delta,
    });
  }

  contentDelta(messageId: string, delta: string): void {
    if (!delta) return;
    // 有的路径可能不走 assistantMessageAdded（例如恢复会话后直接出内容），
    // 那就补一个槽位，别把文本丢掉。
    if (this.assistantTexts.length === 0) this.assistantTexts.push("");
    this.assistantTexts[this.assistantTexts.length - 1] += delta;
    if (this.format !== "stream-json") return;
    this.writeEvent({
      type: "assistant",
      subtype: "content_delta",
      message_id: messageId,
      delta,
    });
  }

  /**
   * 工具事件。
   *
   * SDK 的四个阶段一一对应到事件：
   * - `start`：工具刚冒头（名字与 id 已知，参数还在流里）→ `begin`。只在
   *   `--include-partial-messages` 下发出，一个 id 一次。
   * - `streaming`：参数增量 → `delta`（`input_delta`），同样只在那个开关下发出。
   * - `running`：执行开始，参数已完整 → `start`。**按 id 去重**——
   *   `onShortResultUpdate` 会带着 `running` 再发一次，不去重就会重复记一条调用。
   * - `end`：拿到最终成功/失败 → `end`。权限拒绝的路径**只有 end 没有 running**，
   *   所以条目必须在两个阶段都能建立，否则被拒的工具会从序列里消失。
   *
   * `end` 必须真的是执行结束。Messages 后端在内容块收尾时会先发一个**执行前**的
   * `end`（`services/anthropicMessagesApi.ts` 的 `content_block_stop` 分支，只带
   * 参数、不带结果），它在执行层之外，不能算这次调用的结束：照单收下会让
   * `tool/end` 抢在 `tool/start` 前面，并把这个 id 的去重位占掉，真正执行开始时
   * 反而被吞。执行结束的每个 `end` 都带 `success`，那条不收即可。
   */
  toolUpdate(params: ToolBlockUpdateCallbackParams): void {
    const { id, stage } = params;
    if (!id) return;

    if (stage === "start") {
      if (!this.includePartialMessages || this.begunTools.has(id)) return;
      this.begunTools.add(id);
      if (this.format === "stream-json") {
        this.writeEvent({
          type: "tool",
          subtype: "begin",
          message_id: params.messageId,
          tool_use_id: id,
          name: params.name,
        });
      }
      return;
    }

    if (stage === "streaming") {
      if (!this.includePartialMessages) return;
      const inputDelta = params.parametersChunk;
      // 空帧不写：没内容的增量是噪音，消费方按序拼接时也用不上。
      if (!inputDelta) return;
      if (this.format === "stream-json") {
        this.writeEvent({
          type: "tool",
          subtype: "delta",
          message_id: params.messageId,
          tool_use_id: id,
          input_delta: inputDelta,
        });
      }
      return;
    }

    if (stage === "running") {
      if (this.toolCalls.has(id)) return;
      const record = this.upsertToolCall(id, params);
      if (this.format === "stream-json") {
        this.writeEvent({
          type: "tool",
          subtype: "start",
          message_id: params.messageId,
          tool_use_id: id,
          name: record.name,
          input: record.input,
        });
      }
      return;
    }

    if (stage === "end") {
      // 执行前的那个 end（参数收齐、还没跑）只带参数：不是这条调用的结束。
      if (params.success === undefined) return;
      const record = this.upsertToolCall(id, params);
      record.success = params.success;
      if (params.error) record.error = params.error;
      if (this.format === "stream-json") {
        this.writeEvent({
          type: "tool",
          subtype: "end",
          message_id: params.messageId,
          tool_use_id: id,
          name: record.name,
          success: record.success,
          error: record.error,
        });
      }
    }
  }

  /** 错误块：进 `errors`，不改 `is_error`——工具失败不等于本次运行失败。 */
  error(message: string): void {
    this.errors.push(message);
    if (this.format !== "stream-json") return;
    this.writeEvent({ type: "error", message });
  }

  /** 生成 envelope；结构化模式下同时写出去（json 单条 / stream-json 末行）。 */
  result(input: PrintResultInput): PrintResult {
    const turnLimitReached = input.turnLimitReached === true;
    const errors = [...this.errors];
    const resultText = this.finalText();
    // 到限是「循环自己停下」，文案照抄 CC，并进 errors 让消费方不必读
    // terminal_reason 也能看出原因；已经有一条同样的话就不重复塞。
    const maxTurnsMessage =
      turnLimitReached && input.maxTurns !== undefined
        ? `Reached maximum number of turns (${input.maxTurns})`
        : turnLimitReached
          ? "Reached maximum number of turns"
          : undefined;
    if (maxTurnsMessage && !errors.includes(maxTurnsMessage)) {
      errors.push(maxTurnsMessage);
    }
    // 除了「抛错」，还有一类运行失败不会抛出：模型不可用 / 鉴权失败这类请求级
    // 错误只落一个错误块，循环正常收尾。判据取「有错且一句话正文都没产出」——
    // 压缩失败、hook 报错这类可恢复错误后面还跟着回答，不会被算成失败。
    const isError =
      (input.isError ?? false) ||
      turnLimitReached ||
      (errors.length > 0 && resultText === "");
    const envelope: PrintResult = {
      type: "result",
      subtype: turnLimitReached
        ? "error_max_turns"
        : isError
          ? "error_during_execution"
          : "success",
      is_error: isError,
      session_id: input.sessionId,
      // 到限路径的 num_turns 就是传进来的上限（那是真正发起的请求次数）；
      // 成功路径维持既有口径（按 assistant 消息累计）。
      num_turns:
        turnLimitReached && input.maxTurns ? input.maxTurns : this.numTurns,
      duration_ms: input.durationMs,
      usage: sumUsage(input.usages),
      model_usage: calculateTokenSummary(input.usages),
      tool_calls: [...this.toolCalls.values()],
      ...(turnLimitReached ? { terminal_reason: "max_turns" as const } : {}),
      ...(errors.length > 0 ? { errors } : {}),
      // 失败版没有 result（对齐 CC 的错误版）；成功版即使为空也给空串
      ...(isError ? {} : { result: resultText }),
    };
    if (this.structured) {
      this.writeEvent(envelope, false);
    } else {
      // text 模式的唯一 stdout 写点：最终答案（结尾补一个换行），失败时是
      // Claude Code 的同款文案「Execution error」（**不带**结尾换行，它只在
      // 成功分支补换行，逐字照抄）；到限用 CC 的 `Error: Reached max turns (N)`。
      this.writeStdout(
        maxTurnsMessage
          ? `Error: Reached max turns (${input.maxTurns})\n`
          : isError
            ? "Execution error"
            : withTrailingNewline(resultText),
      );
    }
    return envelope;
  }

  /** 最后一条助手消息的文本；`result` 取它（不是整个会话）。 */
  private finalText(): string {
    return this.assistantTexts[this.assistantTexts.length - 1] ?? "";
  }

  private upsertToolCall(
    id: string,
    params: ToolBlockUpdateCallbackParams,
  ): ToolCallRecord {
    let record = this.toolCalls.get(id);
    if (!record) {
      record = {
        id,
        name: params.name,
        input: parseToolInput(params.parameters),
      };
      this.toolCalls.set(id, record);
      return record;
    }
    if (record.name === undefined && params.name) record.name = params.name;
    if (record.input === undefined && params.parameters) {
      record.input = parseToolInput(params.parameters);
    }
    return record;
  }

  private writeEvent(event: object, bufferable = true): void {
    const line = JSON.stringify(event) + "\n";
    // 只有 stream-json 有 init，也只有它需要等 init 排在前面。
    if (this.format === "stream-json" && !this.initWritten) {
      if (bufferable) {
        this.pendingBeforeInit.push(line);
        return;
      }
      // 不会再等 init 了（建 agent 就失败）：把押后的事件按序放出来，别丢。
      for (const pending of this.pendingBeforeInit) this.writeStdout(pending);
      this.pendingBeforeInit = [];
    }
    this.writeStdout(line);
  }
}

/** 最终答案按行消费：结尾没有换行就补一个（Claude Code 的 text 模式同样处理）。 */
function withTrailingNewline(text: string): string {
  return text.endsWith("\n") ? text : text + "\n";
}

/** 参数详情：能解析就给对象，解析不了保留原始串（不为难消费方猜）。 */
function parseToolInput(parameters?: string): unknown {
  if (!parameters) return undefined;
  try {
    return JSON.parse(parameters);
  } catch {
    return parameters;
  }
}

// ── stdout 守卫 ────────────────────────────────────────────────
// 手写路由只管得住我们自己的写点；依赖库里的零散 `console.log`、漏删的调试输出照样
// 会撕开 NDJSON 流，而按行解析的消费方一旦遇到脏行就整个崩掉。所以结构化模式下把
// stdout 整体包一层：合法的 JSON 行放行，其余整行转 stderr 并带标记（与 Claude Code
// 的 streamJsonStdoutGuard 同思路，范围只限本次运行）。

export const STDOUT_GUARD_MARKER = "[stdout-guard]";

let originalWrite: typeof process.stdout.write | null = null;
let pendingLine = "";

function isJsonLine(line: string): boolean {
  // 空行在 NDJSON 里是容忍的（末尾换行、分隔空行），不当作脏数据
  if (line.length === 0) return true;
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
}

/** 安装守卫。重复调用是空操作。 */
export function installStdoutGuard(): void {
  if (originalWrite) return;
  originalWrite = process.stdout.write.bind(
    process.stdout,
  ) as typeof process.stdout.write;

  process.stdout.write = function (
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error) => void),
    cb?: (err?: Error) => void,
  ): boolean {
    const text =
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8");
    pendingLine += text;
    let wrote = true;
    let newlineIndex: number;
    while ((newlineIndex = pendingLine.indexOf("\n")) !== -1) {
      const line = pendingLine.slice(0, newlineIndex);
      pendingLine = pendingLine.slice(newlineIndex + 1);
      if (isJsonLine(line)) {
        wrote = originalWrite!(line + "\n") && wrote;
      } else {
        process.stderr.write(`${STDOUT_GUARD_MARKER} ${line}\n`);
      }
    }
    const callback = typeof encodingOrCb === "function" ? encodingOrCb : cb;
    // 回调按写入完成报，即便某行被转到 stderr——调用方的意图（写出去）已被执行
    if (callback) queueMicrotask(() => callback());
    return wrote;
  } as typeof process.stdout.write;
}

/** 卸载守卫并处理缓冲区残余（退出前调用）：合法放行，非法转 stderr。 */
export function uninstallStdoutGuard(): void {
  if (!originalWrite) return;
  const rest = pendingLine;
  pendingLine = "";
  if (rest.length > 0) {
    if (isJsonLine(rest)) {
      originalWrite(rest + "\n");
    } else {
      process.stderr.write(`${STDOUT_GUARD_MARKER} ${rest}\n`);
    }
  }
  process.stdout.write = originalWrite;
  originalWrite = null;
}

/**
 * 等 stdout 排空再退出。
 *
 * `process.exit()` 会截断管道上还没 flush 的写——消费方读到的末行可能少一截。
 * 用一次空写拿回调，回调即「此前排队的写都出完了」（Node 在管道上的语义）。
 */
export function drainStdout(): Promise<void> {
  return new Promise<void>((resolve) => {
    process.stdout.write("", () => resolve());
  });
}
