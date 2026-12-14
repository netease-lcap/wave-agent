import { randomUUID } from "crypto";
import type {
  Message,
  MessageBlock,
  NoticeBlock,
  Usage,
  ToolBlock,
  TaskNotificationBlock,
  UserImage,
} from "../types/index.js";
import { readFileSync } from "fs";
import { extname } from "path";
import { ChatCompletionMessageFunctionToolCall } from "openai/resources.js";
import { logger } from "./globalLogger.js";

// Base user message parameters interface
export interface UserMessageParams {
  content: string;
  customCommandContent?: string;
  images?: UserImage[];
  isMeta?: boolean;
  /** 见 `Message.startsTurn`：这一行开启新的一段。 */
  startsTurn?: boolean;
}

// Parameter interfaces for message operations
export interface AddUserMessageParams extends UserMessageParams {
  messages: Message[];
  id?: string;
}

export interface UpdateToolBlockParams {
  messages: Message[];
  id: string;
  messageId?: string; // Optional message ID to target a specific message
  parameters?: string;
  result?: string;
  success?: boolean;
  error?: string;
  /**
   * Tool execution stage:
   * - 'start': Tool call initiated during AI streaming
   * - 'streaming': Tool parameters being received incrementally
   * - 'running': Tool execution in progress
   * - 'end': Tool execution completed with final result
   */
  stage?: "start" | "streaming" | "running" | "end";
  name?: string;
  shortResult?: string;
  startLineNumber?: number;
  images?: Array<{
    data: string;
    mediaType?: string;
    path?: string;
    note?: string;
  }>;
  compactParams?: string;
  parametersChunk?: string; // Incremental parameter updates for streaming
  backgroundTaskId?: string;
  backgroundedByUser?: boolean;
  assistantAutoBackgrounded?: boolean;
  /**
   * Tool names reached inside a sandboxed call (`REPL`), in call order with
   * repeats kept — the only trace a deferred tool's call leaves (see
   * `ToolBlock.nestedToolCalls`).
   */
  nestedToolCalls?: string[];
  /**
   * 这一块里现在挂着可后台化的前台任务（见 `ToolBlock.backgroundable`）。
   * 只有 REPL 这类「嵌套调用没有自己的块」的工具需要置位；shell 族与 Agent 的块
   * 按块名就能判。
   */
  backgroundable?: boolean;
  /**
   * 工具结果的结构化本体（`ToolResult.data`）。新转录与 `result` 双写：`result`
   * 是全文、这里是剥过大块载荷的骨架（见 `ToolBlock.data` 与
   * `tools/resultData/strip.ts`）。传 `undefined` 等于「这次不改这一格」。
   */
  data?: unknown;
  timestamp?: number;
}

// Agent specific interfaces (without messages parameter)
export type AgentToolBlockUpdateParams = Omit<
  UpdateToolBlockParams,
  "messages"
>;

// Callback payload type — SDK always fills messageId (required)
export type ToolBlockUpdateCallbackParams = Omit<
  AgentToolBlockUpdateParams,
  "messageId"
> & {
  messageId: string;
};

export interface AddNoticeBlockParams {
  messages: Message[];
  content: string;
  level: NoticeBlock["level"];
}

/**
 * Convert image file path to base64 format
 * @param imagePath Image file path
 * @returns base64 format image data URL, or `undefined` when the file cannot be
 *   used as an image (unreadable, empty, or an extension we cannot map to a
 *   MIME type). Callers must skip the image instead of sending an empty or
 *   mislabelled payload — the model gateway rejects both with
 *   `HTTP 400 ... You have uploaded an unsupported image`.
 */
export const convertImageToBase64 = (imagePath: string): string | undefined => {
  let imageBuffer: Buffer;
  try {
    imageBuffer = readFileSync(imagePath);
  } catch (error) {
    logger.error(`Failed to convert image to base64: ${imagePath}`, error);
    return undefined;
  }

  if (imageBuffer.length === 0) {
    logger.warn(`Skipping empty image file: ${imagePath}`);
    return undefined;
  }

  const ext = extname(imagePath).toLowerCase().substring(1);

  // Determine MIME type based on file extension. Unknown extensions are NOT
  // relabelled as image/png (that is how svg/heic/avif bytes used to reach the
  // model dressed up as PNG).
  let mimeType: string;
  switch (ext) {
    case "jpg":
    case "jpeg":
      mimeType = "image/jpeg";
      break;
    case "png":
      mimeType = "image/png";
      break;
    case "gif":
      mimeType = "image/gif";
      break;
    case "webp":
      mimeType = "image/webp";
      break;
    case "bmp":
      mimeType = "image/bmp";
      break;
    default:
      logger.warn(`Skipping image with unsupported extension: ${imagePath}`);
      return undefined;
  }

  const base64String = imageBuffer.toString("base64");
  return `data:${mimeType};base64,${base64String}`;
};

export const generateMessageId = (): string => `msg-${randomUUID()}`;

// Add user message
export const addUserMessageToMessages = ({
  messages,
  content,
  customCommandContent,
  images,
  id,
  isMeta,
  startsTurn,
}: AddUserMessageParams): Message[] => {
  const blocks: Message["blocks"] = [];

  // Create text block with optional customCommandContent
  const textBlock = {
    type: "text" as const,
    content,
    stage: "end" as const,
    ...(customCommandContent && { customCommandContent }),
  };
  blocks.push(textBlock);

  // If there are images, add image block. The bytes stay in the block (aligned
  // with Claude Code: they live in memory and in the transcript, so any GUI can
  // preview them without asking its host); the host-side file the same bytes
  // were written to rides alongside for `[Image source: <path>]`.
  if (images && images.length > 0) {
    const imagePaths: string[] = [];
    for (const img of images) {
      if (img.filePath) imagePaths.push(img.filePath);
    }
    blocks.push({
      type: "image",
      imageUrls: images.map((img) => img.path),
      // All or nothing: a partial list would misalign with `imageUrls`.
      ...(imagePaths.length === images.length && { imagePaths }),
    });
  }

  const userMessage: Message = {
    id: id || generateMessageId(),
    role: "user",
    blocks,
    timestamp: new Date().toISOString(),
    ...(isMeta !== undefined && { isMeta }),
    ...(startsTurn !== undefined && { startsTurn }),
  };
  return [...messages, userMessage];
};

/**
 * Update a user message's content by its ID.
 */
export const updateUserMessageInMessages = (
  messages: Message[],
  id: string,
  params: Partial<UserMessageParams>,
): Message[] => {
  return messages.map((msg) => {
    if (msg.id === id && msg.role === "user") {
      const newBlocks = msg.blocks.map((block) => {
        if (block.type === "text") {
          return {
            ...block,
            ...(params.content !== undefined && { content: params.content }),
            ...(params.customCommandContent !== undefined && {
              customCommandContent: params.customCommandContent,
            }),
          };
        }
        return block;
      });
      return {
        ...msg,
        blocks: newBlocks,
        ...(params.isMeta !== undefined && { isMeta: params.isMeta }),
      };
    }
    return msg;
  });
};

// Add assistant message (support one-time addition of answer and tool calls)
export const addAssistantMessageToMessages = (
  messages: Message[],
  content?: string,
  toolCalls?: ChatCompletionMessageFunctionToolCall[],
  usage?: Usage,
  additionalFields?: Record<string, unknown>,
): Message[] => {
  const blocks: Message["blocks"] = [];

  // If there's answer content, add text block
  if (content) {
    blocks.push({ type: "text", content: content });
  }

  // If there are tool calls, add tool blocks
  if (toolCalls && toolCalls.length > 0) {
    toolCalls.forEach((toolCall) => {
      blocks.push({
        type: "tool",
        parameters: toolCall.function.arguments || "",
        result: "",
        id: toolCall.id || "",
        name: toolCall.function?.name || "",
        stage: "start",
      });
    });
  }

  const initialAssistantMessage: Message = {
    id: generateMessageId(),
    role: "assistant",
    blocks,
    timestamp: new Date().toISOString(),
    usage, // Include usage data if provided
    ...(additionalFields ? { additionalFields: { ...additionalFields } } : {}),
  };

  return [...messages, initialAssistantMessage];
};

/**
 * Add a tool block to a specific message by ID.
 */
export const addToolBlockToMessageInMessages = (
  messages: Message[],
  messageId: string,
  params: Omit<AgentToolBlockUpdateParams, "id">,
): { messages: Message[]; toolBlockId: string } => {
  const toolBlockId = randomUUID();
  const newMessages = messages.map((msg) => {
    if (msg.id === messageId) {
      return {
        ...msg,
        blocks: [
          ...msg.blocks,
          {
            type: "tool" as const,
            id: toolBlockId,
            name: params.name || "unknown",
            parameters: params.parameters || "",
            stage: "start",
            // `...params` 原样带上 `data`；`result` 只在调用方真的给了时才落，
            // 不在这里塞一个空串（阶段 2 起文本可由 `data` 现渲）。
            ...params,
          } as ToolBlock,
        ],
      };
    }
    return msg;
  });
  return { messages: newMessages, toolBlockId };
};

// Update Tool Block of the last assistant or user message
export const updateToolBlockInMessage = ({
  messages,
  id,
  messageId,
  parameters,
  result,
  success,
  error,
  stage,
  name,
  shortResult,
  startLineNumber,
  images,
  compactParams,
  parametersChunk,
  backgroundTaskId,
  backgroundedByUser,
  assistantAutoBackgrounded,
  nestedToolCalls,
  backgroundable,
  data,
}: UpdateToolBlockParams): { messages: Message[]; messageId?: string } => {
  const newMessages = [...messages];

  // If messageId is provided, target that specific message
  if (messageId) {
    const messageIndex = newMessages.findIndex((msg) => msg.id === messageId);
    if (messageIndex !== -1) {
      const toolBlockIndex = newMessages[messageIndex].blocks.findIndex(
        (block) => block.type === "tool" && block.id === id,
      );

      if (toolBlockIndex !== -1) {
        const toolBlock = newMessages[messageIndex].blocks[toolBlockIndex];
        if (toolBlock.type === "tool") {
          if (parameters !== undefined) toolBlock.parameters = parameters;
          else if (parametersChunk !== undefined)
            toolBlock.parameters =
              (toolBlock.parameters || "") + parametersChunk;
          if (result !== undefined) toolBlock.result = result;
          if (shortResult !== undefined) toolBlock.shortResult = shortResult;
          if (startLineNumber !== undefined)
            toolBlock.startLineNumber = startLineNumber;
          if (images !== undefined) toolBlock.images = images;
          if (success !== undefined) toolBlock.success = success;
          if (error !== undefined) toolBlock.error = error;
          if (stage !== undefined) toolBlock.stage = stage;
          if (compactParams !== undefined)
            toolBlock.compactParams = compactParams;
          if (parametersChunk !== undefined)
            toolBlock.parametersChunk = parametersChunk;
          if (backgroundTaskId !== undefined)
            toolBlock.backgroundTaskId = backgroundTaskId;
          if (backgroundedByUser !== undefined)
            toolBlock.backgroundedByUser = backgroundedByUser;
          if (assistantAutoBackgrounded !== undefined)
            toolBlock.assistantAutoBackgrounded = assistantAutoBackgrounded;
          if (nestedToolCalls !== undefined)
            toolBlock.nestedToolCalls = nestedToolCalls;
          if (backgroundable !== undefined)
            toolBlock.backgroundable = backgroundable;
          if (data !== undefined) toolBlock.data = data;
        }
      }
    }
    return { messages: newMessages, messageId };
  }

  // Find the last assistant or user message
  for (let i = newMessages.length - 1; i >= 0; i--) {
    if (newMessages[i].role === "assistant" || newMessages[i].role === "user") {
      const toolBlockIndex = newMessages[i].blocks.findIndex(
        (block) => block.type === "tool" && block.id === id,
      );

      if (toolBlockIndex !== -1) {
        const toolBlock = newMessages[i].blocks[toolBlockIndex];
        if (toolBlock.type === "tool") {
          if (parameters !== undefined) toolBlock.parameters = parameters;
          else if (parametersChunk !== undefined)
            toolBlock.parameters =
              (toolBlock.parameters || "") + parametersChunk;
          if (result !== undefined) toolBlock.result = result;
          if (shortResult !== undefined) toolBlock.shortResult = shortResult;
          if (startLineNumber !== undefined)
            toolBlock.startLineNumber = startLineNumber;
          if (images !== undefined) toolBlock.images = images; // Add image data update
          if (success !== undefined) toolBlock.success = success;
          if (error !== undefined) toolBlock.error = error;
          if (stage !== undefined) toolBlock.stage = stage;
          if (compactParams !== undefined)
            toolBlock.compactParams = compactParams;
          if (parametersChunk !== undefined)
            toolBlock.parametersChunk = parametersChunk;
          if (backgroundTaskId !== undefined)
            toolBlock.backgroundTaskId = backgroundTaskId;
          if (backgroundedByUser !== undefined)
            toolBlock.backgroundedByUser = backgroundedByUser;
          if (assistantAutoBackgrounded !== undefined)
            toolBlock.assistantAutoBackgrounded = assistantAutoBackgrounded;
          if (nestedToolCalls !== undefined)
            toolBlock.nestedToolCalls = nestedToolCalls;
          if (backgroundable !== undefined)
            toolBlock.backgroundable = backgroundable;
          if (data !== undefined) toolBlock.data = data;
        }
        const foundMessageId = newMessages[i].id;
        return { messages: newMessages, messageId: foundMessageId };
      } else if (newMessages[i].role === "assistant") {
        // If existing block not found in assistant message, create new one
        // This handles cases where we're streaming tool parameters before execution
        newMessages[i].blocks.push({
          type: "tool",
          parameters:
            parameters !== undefined ? parameters : (parametersChunk ?? ""),
          // 不写 `result: result || ""`：块上只有 `data` 时没有这段文本，凭空塞
          // 一个空串会让下游（导出、上下文抓取、计数）把「没有结果」当成「结果是
          // 空串」，把 `shortResult` / `error` 那几条兜底全挡掉。
          ...(result !== undefined ? { result } : {}),
          shortResult: shortResult,
          startLineNumber: startLineNumber,
          images: images, // Add image data
          id: id,
          name: name || "unknown",
          success: success,
          error: error,
          stage: stage ?? "start",
          compactParams: compactParams,
          parametersChunk: parametersChunk,
          backgroundTaskId: backgroundTaskId,
          backgroundedByUser: backgroundedByUser,
          assistantAutoBackgrounded: assistantAutoBackgrounded,
          nestedToolCalls: nestedToolCalls,
          data: data,
        });
        const foundMessageId = newMessages[i].id;
        return { messages: newMessages, messageId: foundMessageId };
      }
    }
  }
  return { messages: newMessages };
};

/**
 * Append a block to the last assistant message, creating that message when the
 * conversation currently ends on a user turn.
 */
const appendBlockToLastAssistant = (
  messages: Message[],
  block: MessageBlock,
): Message[] => {
  const newMessages = [...messages];
  const lastMessage = newMessages[newMessages.length - 1];
  if (lastMessage && lastMessage.role === "assistant") {
    newMessages[newMessages.length - 1] = {
      ...lastMessage,
      blocks: [...lastMessage.blocks, block],
    };
  } else {
    newMessages.push({
      id: generateMessageId(),
      role: "assistant",
      blocks: [block],
      timestamp: new Date().toISOString(),
    });
  }
  return newMessages;
};

// Add Error Block to the last assistant message
/**
 * Append a human-facing line to the last assistant message.
 *
 * One entry point for every level: an error and a hook's status line land in
 * the same place, so the placement rule cannot drift between them (the CLI and
 * the webview reducer both rely on "onto the last assistant message, else a
 * new one below the latest user message").
 */
export const addNoticeBlockToMessage = ({
  messages,
  content,
  level,
}: AddNoticeBlockParams): Message[] =>
  appendBlockToLastAssistant(messages, { type: "notice", level, content });

/**
 * Helper to count tool blocks in messages
 */
export function countToolBlocks(messages: Message[]): number {
  let toolCount = 0;
  messages.forEach((msg) => {
    msg.blocks.forEach((block) => {
      if (block.type === "tool") {
        toolCount++;
      }
    });
  });
  return toolCount;
}

/**
 * Remove the last user message from the conversation
 * Used for hook error handling when the user prompt needs to be erased
 */
export const removeLastUserMessage = (messages: Message[]): Message[] => {
  const newMessages = [...messages];
  for (let i = newMessages.length - 1; i >= 0; i--) {
    if (newMessages[i].role === "user") {
      newMessages.splice(i, 1);
      break;
    }
  }
  return newMessages;
};

/**
 * Efficiently clone a message for UI freezing.
 * Clones the message object and its blocks array, but reuses string references.
 */
export function cloneMessage(message: Message): Message {
  return {
    ...message,
    blocks: message.blocks.map((block) => {
      const clonedBlock = { ...block };
      // Deep clone arrays/objects within blocks if they exist
      if (clonedBlock.type === "tool" && clonedBlock.images) {
        clonedBlock.images = clonedBlock.images.map((img) => ({ ...img }));
      } else if (clonedBlock.type === "image") {
        if (clonedBlock.imageUrls) {
          clonedBlock.imageUrls = [...clonedBlock.imageUrls];
        }
        if (clonedBlock.imagePaths) {
          clonedBlock.imagePaths = [...clonedBlock.imagePaths];
        }
      } else if (clonedBlock.type === "file_history" && clonedBlock.snapshots) {
        clonedBlock.snapshots = clonedBlock.snapshots.map((s) => ({ ...s }));
      }
      return clonedBlock;
    }) as Message["blocks"],
    // Clone additionalFields if it exists
    ...(message.additionalFields
      ? { additionalFields: { ...message.additionalFields } }
      : {}),
  };
}

/**
 * Helper to format tool and token summary
 */
export function formatToolTokenSummary(
  toolCount: number,
  tokens: number,
): string {
  if (toolCount === 0) {
    return "";
  }
  let summary = `(${toolCount} tools`;
  if (tokens > 0) {
    summary += ` | ${tokens.toLocaleString()} tokens`;
  }
  summary += ")";
  return summary;
}

/**
 * Fold a message list at the last compact boundary — returns only messages from
 * the most recent compact summary forward. Mirrors what is sent to the LLM
 * (convertMessagesForAPI stops at the last compact block), so the display layer
 * matches the AI context. The session file keeps the full history; folding is
 * display-only.
 */
export function sliceFromLastCompact(messages: Message[]): Message[] {
  let lastCompactIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].blocks?.some((b) => b.type === "compact")) {
      lastCompactIndex = i;
      break;
    }
  }
  return lastCompactIndex >= 0 ? messages.slice(lastCompactIndex) : messages;
}

/**
 * 剥掉「压缩前那批响应」留在上下文里的 `usage`（摘要块自己的保留）。
 *
 * 折表后列表是 `[摘要, ...保留轮次]`，那些保留轮次是压缩前发出的请求产出的，
 * 它们的 `usage.total_tokens` 量的是**已经折掉的历史**。留在列表上，请求前估算
 * （`estimateContextTokens`）、用量环（`latestTotalTokens`）与会话列表都会把它
 * 当成「现在的上下文有多大」——真机上压缩完环仍是 100%，下一次输入又触发一次
 * 自动压缩（spec `core/message-compact.md` 场景 6）。
 *
 * 折表（`compactMessagesAndUpdateSession`）与恢复（`initializeFromSession`）都要
 * 过一遍：恢复时这些 usage 还在转录里，切片切得掉消息、切不掉数字。摘要块自身
 * 的 usage 保留 —— 那是「压缩这次调用」的记账，扫描规则（只认边界之后）已经把它
 * 排除在上下文口径之外。
 */
export function withoutPreCompactionUsage(messages: Message[]): Message[] {
  return messages.map((message) => {
    if (
      !message.usage ||
      message.blocks?.some((block) => block.type === "compact")
    ) {
      return message;
    }
    const copy = { ...message };
    delete copy.usage;
    return copy;
  });
}

/**
 * Extracts displayable text from a Message object, handling various block types.
 * Returns the first available content block.
 */
export function getMessageContent(message: Message): string {
  // Find first available content block
  const textBlock = message.blocks.find((block) => block.type === "text");
  if (textBlock && "content" in textBlock) {
    return textBlock.content;
  }

  const compactBlock = message.blocks.find((block) => block.type === "compact");
  if (compactBlock && "content" in compactBlock) {
    return compactBlock.content;
  }

  return "";
}

export interface AddNotificationMessageParams {
  messages: Message[];
  taskId: string;
  // Derived rather than repeated: the union lives on the block, and a copy here
  // silently excludes any member added there.
  taskType: TaskNotificationBlock["taskType"];
  /** `"running"` = still alive, not terminal (see TaskNotificationBlock). */
  status: "running" | "completed" | "failed" | "killed" | "aborted";
  summary: string;
  outputFile?: string;
  result?: string;
  usage?: TaskNotificationBlock["usage"];
  /** 见 `Message.startsTurn`：轮末 drain / 空闲唤醒开启新的一段。 */
  startsTurn?: boolean;
}

export const addNotificationMessageToMessages = ({
  messages,
  taskId,
  taskType,
  status,
  summary,
  outputFile,
  result,
  usage,
  startsTurn,
}: AddNotificationMessageParams): Message[] => {
  const block: TaskNotificationBlock = {
    type: "task_notification",
    taskId,
    taskType,
    status,
    summary,
    ...(outputFile !== undefined && { outputFile }),
    ...(result !== undefined && { result }),
    ...(usage !== undefined && { usage }),
  };

  const notificationMessage: Message = {
    id: generateMessageId(),
    role: "user",
    blocks: [block],
    isMeta: true,
    timestamp: new Date().toISOString(),
    ...(startsTurn !== undefined && { startsTurn }),
  };

  return [...messages, notificationMessage];
};

/**
 * 首条非 meta 用户消息的正文；会话列表在没有自定义标题时拿它当标题。
 *
 * 单独导出是因为恢复会话（扫转录时顺手取）与会话列表两条路都要它，而恢复
 * 那条路不能为此把整条线程攒进内存。
 */
export function firstUserTextOf(message: Message): string | undefined {
  if (message.role !== "user" || message.isMeta) return undefined;
  for (const block of message.blocks) {
    if (block.type !== "text") continue;
    const text = block.content.trim();
    if (text) return text;
  }
  return undefined;
}

export function findFirstUserText(
  messages: readonly Message[],
): string | undefined {
  for (const message of messages) {
    const text = firstUserTextOf(message);
    if (text) return text;
  }
  return undefined;
}
