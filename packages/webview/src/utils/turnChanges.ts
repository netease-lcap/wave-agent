/**
 * 本轮改动（spec desktop/desktop-session-rail.md「对话流本轮的改动条」）。
 *
 * 对话流每一轮末尾那条改动条的数据派生：把这一轮成功完成的写文件工具调用按
 * 路径聚合，得到「改过哪些文件、各增删多少行」。
 *
 * 为什么读工具块而不是 git：这条条回答的是「**这一轮**动了什么」，git 的
 * 未提交范围是整份工作区（跨轮、跨会话、还夹着用户自己的手改），两者口径不同。
 * 工具块里的 `data.linesAdded / data.linesRemoved` 是工具自己报的增量，天然
 * 一轮一份；也因此在没有 git 的宿主（远控页、SSH 会话）上一样能用。
 *
 * 纯函数、不碰 DOM 与宿主：聚合规则（成功才计、同路径累加、Write 覆盖、轮边界）
 * 就是这条条的全部契约，单独测。
 */

import { WRITE_TOOL_NAME } from "wave-agent-sdk/constants";
import type { Message, ToolBlock } from "wave-agent-sdk/types";

/** 改动条里的一行文件。 */
export interface TurnChange {
  /** 工具报的文件路径（原样，不在这里补成绝对路径 —— 打开文件另有统一口径）。 */
  path: string;
  additions: number;
  deletions: number;
}

/** 某一轮的改动，挂在 `messageIndex` 那条助手消息的下面。 */
export interface TurnChangesAtTail {
  /** 这一轮**最后一条**助手消息在消息数组里的下标（改动条挂在它的虚拟行里）。 */
  messageIndex: number;
  changes: TurnChange[];
}

/** 一次写文件工具调用从 `data` 里读出来的东西。 */
interface EditCall {
  filePath: string;
  additions: number;
  deletions: number;
  /** `Write` 是整体覆盖：它的行数不与此前同文件的编辑相加。 */
  isWrite: boolean;
}

/**
 * 从工具块的 `data` 里读一次编辑调用。
 *
 * 判据是**数据形状**而不是工具名：`data` 必须同时带 `filePath`、
 * `linesAdded`、`linesRemoved` 才算「改了文件、且知道改了多少」。宿主必须把
 * `data` 当未知结构（SDK 的 ToolBlock 注释），所以这里逐字段判类型；只带
 * `filePath` 的块（Read / LSP / 老形态没有结构化结果的工具）一律不算。
 */
const readEditCall = (block: ToolBlock): EditCall | null => {
  const data = block.data;
  if (typeof data !== "object" || data === null) return null;
  if (
    !("filePath" in data) ||
    !("linesAdded" in data) ||
    !("linesRemoved" in data)
  ) {
    return null;
  }
  const filePath = data.filePath;
  const additions = data.linesAdded;
  const deletions = data.linesRemoved;
  if (typeof filePath !== "string" || filePath.length === 0) return null;
  if (typeof additions !== "number" || !Number.isFinite(additions)) return null;
  if (typeof deletions !== "number" || !Number.isFinite(deletions)) return null;
  const type = "type" in data ? data.type : undefined;
  return {
    filePath,
    additions,
    deletions,
    // Write 的结果里 `type` 是 create/update（Edit 没有这个字段）；块名也认，
    // 免得将来某个工具的结果里恰好也有个 `type`。
    isWrite:
      block.name === WRITE_TOOL_NAME || type === "create" || type === "update",
  };
};

/** 一段消息里的写文件调用 → 按路径聚合（首次出现的位置即顺序，同路径累加）。 */
const aggregate = (messages: Message[]): TurnChange[] => {
  const byPath = new Map<string, TurnChange>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const block of message.blocks ?? []) {
      if (block.type !== "tool") continue;
      // 还没结束、或失败（被拒、路径不存在、参数不合法）的调用不算：它们没改到
      // 文件，行数也是半截的。
      if (block.stage !== "end" || block.success === false) continue;
      const call = readEditCall(block);
      if (!call) continue;
      const previous = byPath.get(call.filePath);
      if (previous === undefined || call.isWrite) {
        // `Map.set` 命中已有键时保留原来的位置：同一个文件反复改，行数跟着涨，
        // 但它不会因此跳到列表末尾。
        byPath.set(call.filePath, {
          path: call.filePath,
          additions: call.additions,
          deletions: call.deletions,
        });
        continue;
      }
      previous.additions += call.additions;
      previous.deletions += call.deletions;
    }
  }
  return [...byPath.values()];
};

/**
 * 「本轮」= 最后一条非 meta 用户消息**之后**的全部消息；整段里没有用户消息
 * （转录被截断、首屏从助手消息起）时就是全部消息。
 *
 * `isMeta` 的用户消息是宿主塞进来的上下文（不是人说的话），它不构成轮的边界
 * ——把它们当边界，会把当前这一轮从中间劈开、只剩后半截的改动。
 */
const currentTurnMessages = (messages: Message[]): Message[] => {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user" && !message.isMeta) {
      return messages.slice(index + 1);
    }
  }
  return messages;
};

/** 最后这一轮的改动（聚合后，按文件首次出现的顺序）。 */
export function collectTurnChanges(messages: Message[]): TurnChange[] {
  return aggregate(currentTurnMessages(messages));
}

/**
 * 每一轮的改动，各按「这一轮最后一条助手消息」定位。
 *
 * 历史轮次也要各自的条（随消息一起滚，不是只跟当前轮动的吸底条），所以一次
 * 扫完整份流、按轮的边界切段，而不是只算最后一轮。
 */
export function collectTurnChangesByTail(
  messages: Message[],
): TurnChangesAtTail[] {
  const result: TurnChangesAtTail[] = [];
  let turn: Message[] = [];
  let tail = -1;
  const flush = () => {
    if (tail >= 0) {
      const changes = aggregate(turn);
      if (changes.length > 0) result.push({ messageIndex: tail, changes });
    }
    turn = [];
    tail = -1;
  };
  messages.forEach((message, index) => {
    if (message.role === "user") {
      if (!message.isMeta) flush();
      return;
    }
    turn.push(message);
    tail = index;
  });
  flush();
  return result;
}

/**
 * 点「撤销」时发给模型的那条消息：说明作用范围 + 一份文件清单。
 *
 * 走的是普通发消息（由模型自己执行撤销），不是宿主侧的直接回滚：宿主回滚是
 * 「回到某个 checkpoint」，与「只撤销这一轮这几个文件」不是同一件事；让知道
 * 这一轮改了什么的那一方去做，才不会把别人的改动一起冲掉。
 */
export function undoTurnChangesPrompt(changes: readonly TurnChange[]): string {
  const lines = changes.map((change) => `- \`${change.path}\``);
  return [
    `撤销你上一轮对以下 ${changes.length} 个文件的改动，把它们恢复到之前的状态：`,
    ...lines,
  ].join("\n");
}
