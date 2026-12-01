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
 * 数据来源是 `collectFileOpList`：顶层 `Write` / `Edit` 块与 `REPL` 块里的嵌套写
 * 都被展开成同一种写操作。少了这一层，核心工具收进 REPL（`enableReplCoreTools`）
 * 的会话每一轮都是空集 —— 那正是这条条「看不见」的原因。
 *
 * 纯函数、不碰 DOM 与宿主：聚合规则（成功才计、同路径累加、Write 覆盖、轮边界）
 * 就是这条条的全部契约，单独测。
 */

import type { Message } from "wave-agent-sdk/types";
import { toAbsoluteFilePath } from "./messageUtils";
import { collectFileOpList } from "./toolFileOps";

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

/**
 * 一段消息里的写操作 → 按路径聚合（首次出现的位置即顺序，同路径累加）。
 *
 * 「哪一次算写、写的是哪个文件、增删多少行」不在这里判 —— 那套判据与 `REPL` 块内
 * 嵌套调用的展开一起放在 `toolFileOps.ts`，改动条只做聚合。这一步是必须的：核心
 * 工具收进 REPL 之后写操作不再以顶层 `Write` / `Edit` 块出现，只按顶层块读的话
 * 每一轮都是空集，改动条整条不渲染。
 *
 * 没有行数的写（老宿主的结果只有路径）不计：这条条回答的是「增删多少行」。
 */
const aggregate = (messages: Message[]): TurnChange[] => {
  const byPath = new Map<string, TurnChange>();
  const assistantMessages = messages.filter(
    (message) => message.role === "assistant",
  );
  for (const op of collectFileOpList(assistantMessages)) {
    if (op.kind !== "write") continue;
    const additions = op.additions;
    const deletions = op.deletions;
    if (typeof additions !== "number" || !Number.isFinite(additions)) continue;
    if (typeof deletions !== "number" || !Number.isFinite(deletions)) continue;
    const previous = byPath.get(op.path);
    // `overwrite` = `Write` 整体覆盖：它的行数不与此前同文件的编辑相加。
    if (previous === undefined || op.overwrite) {
      // `Map.set` 命中已有键时保留原来的位置：同一个文件反复改，行数跟着涨，
      // 但它不会因此跳到列表末尾。
      byPath.set(op.path, { path: op.path, additions, deletions });
      continue;
    }
    previous.additions += additions;
    previous.deletions += deletions;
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

/** 比较路径前的统一口径：正斜杠、去尾斜杠、Windows 盘符路径不分大小写。 */
const comparablePath = (value: string): string => {
  const slashed = value.replace(/\\/g, "/");
  // 尾斜杠去掉，但斜杠根与盘符根都保留成一个能当比较基准的样子。
  const trimmed = slashed.replace(/\/+$/, "") || "/";
  return /^[A-Za-z]:/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
};

/**
 * 这个路径在不在会话的目录里（spec desktop/desktop-session-rail.md 场景 34）。
 *
 * 判据用的根与文件面板、差异面板同一个（工作目录 + 附加目录）：根内的文件点开
 * 有落点，根外的没有 —— 差异面板走 git 树，工作区外的文件在那棵树里根本不存在。
 * 口径同 CC 桌面端：这种行降级成一条只作记录、点不开的行，而不是点下去落进面板
 * 再显示为空。
 *
 * 三种「判不了」都按「在里面」返回，宁可多给一个入口也不误封：根目录集合为空
 * （老宿主没推附加目录、会话还没绑定）、路径拼不出绝对路径、以及以 ~ 开头的
 * 路径（家目录简写由宿主展开，前端不知道展开成什么）。
 *
 * roots[0] 是会话工作目录 —— 工具报的相对路径按它补绝对。
 */
export const isInsideSessionFolders = (
  filePath: string,
  roots: readonly string[],
): boolean => {
  const usable = roots.filter((root) => root !== "");
  if (usable.length === 0) return true;
  if (/^~([\\/]|$)/.test(filePath)) return true;
  const absolute = toAbsoluteFilePath(filePath, usable[0]);
  if (absolute === null) return true;
  const target = comparablePath(absolute);
  return usable.some((root) => {
    const base = comparablePath(root);
    const prefix = base === "/" ? "/" : base + "/";
    return target === base || target.startsWith(prefix);
  });
};
