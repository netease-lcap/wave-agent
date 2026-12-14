/**
 * 一个工具块碰过的文件操作（数据面见 spec `core/repl-tool.md`「结果摘要列出实际的内层
 * 调用」里那条「脚本碰过的文件结构化保留」；消费口径见 `desktop/file-panel.md`
 * 「文件面板列出当前对话的文件」与 `desktop/session-rail.md` 的产出卡）。
 *
 * 为什么要有这一层：核心工具收进 REPL（`enableReplCoreTools`）之后，`Write` /
 * `Edit` 不再出现在消息流的顶层块里 —— 模型写的是 `await tools.Write(...)`，顶层
 * 只剩一个 `REPL` 块。原先三处各自按顶层块名/顶层 `data` 判「改了哪个文件」的读法
 * （产出卡、本对话文件列表、文件面板自动刷新）于是全部读到空集，界面表现为
 * 「改了半天，产出卡不出现」。
 *
 * 展开规则集中在这里，四处都吃它：
 * - `REPL` 块 → 它 `data.fileOps` 里记的每次嵌套调用（SDK 侧由运行时按结果形状
 *   收集，见 `tools/resultData/repl.ts` 的 `ReplFileOpData`）；
 * - `Poll` 块 → 后台脚本的结算结果，同一份 `fileOps` 挂在
 *   `data.events[].result` 上（派发它的 `REPL` 调用只留一张回执）；
 * - `Read` / `Write` / `Edit` → 一块一条，路径取 `parameters.file_path`（老宿主
 *   的结果里没有结构化字段，路径仍要能读出来）；
 * - 其它名字（MCP 写工具）→ 结果里同时带 `filePath` / `linesAdded` /
 *   `linesRemoved` 才算一次写，与 REPL 内同一条判据。
 *
 * 纯函数、不碰宿主：顺序、去重与「成功才算」就是这一层的全部契约。
 */

import {
  EDIT_TOOL_NAME,
  POLL_TOOL_NAME,
  READ_TOOL_NAME,
  REPL_TOOL_NAME,
  WRITE_TOOL_NAME,
} from "wave-agent-sdk/constants";
import type { Message, ToolBlock } from "../types";

/**
 * 入参里的 `file_path`（原样，可能相对）。
 *
 * 结构化结果优先的取法在 `pathOf` 里；这个入口单独留着，是因为老宿主的结果里没有
 * `filePath` 字段，路径只能从入参读。放在这一层而不是文件面板那一层之后：展开器
 * 与它判的是同一件事，不能让后面那层反过来依赖前面。
 */
export const extractToolTargetPath = (b: ToolBlock): string | undefined => {
  if (!b.parameters) return undefined;
  try {
    const params = JSON.parse(b.parameters) as Record<string, unknown>;
    const p = params.file_path;
    return typeof p === "string" && p ? p : undefined;
  } catch {
    return undefined;
  }
};

/** 一次读或写。 */
export interface ToolFileOp {
  kind: "read" | "write";
  /** 工具报的路径（原样，不在这里补成绝对路径 —— 打开文件另有统一口径）。 */
  path: string;
  /** 实际执行这次操作的工具名（`Write` / `Edit` / REPL 里的 MCP 写工具…）。 */
  tool: string;
  /** 仅写：工具自己报的加行数（老宿主可能没有）。 */
  additions?: number;
  /** 仅写：工具自己报的删行数（老宿主可能没有）。 */
  deletions?: number;
  /** 写：这次的计数替换掉同路径此前的计数（`Write` 是整体覆盖）。 */
  overwrite: boolean;
}

/** 一个工具块及其文件操作。 */
export interface BlockFileOps {
  /** 块所在消息（文件面板自动刷新按它去重）。 */
  messageId: string;
  blockId: string | undefined;
  /** 块名（`Write` / `Edit` / `REPL` …），调用方按它判「这块会不会写文件」。 */
  blockName: string;
  /**
   * 这个块的写操作已经生效、界面该据此刷新：普通块是「已结束且没失败」，`REPL`
   * 块是「已结束」（它的 op 本身只收成功的调用，脚本最后抛错不影响已经落盘的写）。
   */
  settled: boolean;
  /** 块内发生过的文件操作，按发生顺序，只含成功的调用。 */
  ops: ToolFileOp[];
}

/**
 * 哪些块即使这次没有任何文件操作也要报出来。
 *
 * `REPL` 在跑的时候还没有 `data`（ops 空），但「块从跑着变成结束」这个转移是
 * 文件面板自动刷新唯一能观测到的信号 —— 少报这一条，REPL 里写完文件后面板永远
 * 不会重读。`Read` 同理（它只产出 read op，不产出写 op）。
 */
const WATCHED_BLOCKS: ReadonlySet<string> = new Set([
  READ_TOOL_NAME,
  WRITE_TOOL_NAME,
  EDIT_TOOL_NAME,
  REPL_TOOL_NAME,
  POLL_TOOL_NAME,
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** 结果里带这组字段 = 一次知道行数的写（顶层与 REPL 内同一条判据）。 */
const hasLineCounts = (
  data: Record<string, unknown>,
): data is { filePath: string; linesAdded: number; linesRemoved: number } =>
  typeof data.filePath === "string" &&
  data.filePath.length > 0 &&
  typeof data.linesAdded === "number" &&
  typeof data.linesRemoved === "number";

/** 一次写的 `overwrite` 判据：`Write` 覆盖、`Edit` 累加（同 CC 的聚合）。 */
const isOverwrite = (
  block: ToolBlock,
  data: Record<string, unknown>,
): boolean =>
  block.name === WRITE_TOOL_NAME ||
  data.type === "create" ||
  data.type === "update";

/** 块对应的那条路径：结构化结果优先，其次入参里的 `file_path`。 */
const pathOf = (
  block: ToolBlock,
  data: Record<string, unknown> | undefined,
) => {
  if (data && typeof data.filePath === "string" && data.filePath.length > 0) {
    return data.filePath;
  }
  return extractToolTargetPath(block);
};

/** `REPL` 块 `data.fileOps` 里的一条 → 宿主侧的 op；形状不对就跳过。 */
const replOp = (raw: unknown): ToolFileOp | undefined => {
  if (!isRecord(raw)) return undefined;
  const path = raw.path;
  if (typeof path !== "string" || path.length === 0) return undefined;
  const tool = typeof raw.tool === "string" ? raw.tool : REPL_TOOL_NAME;
  if (raw.kind === "read")
    return { kind: "read", path, tool, overwrite: false };
  if (raw.kind !== "write") return undefined;
  return {
    kind: "write",
    path,
    tool,
    additions: typeof raw.additions === "number" ? raw.additions : undefined,
    deletions: typeof raw.deletions === "number" ? raw.deletions : undefined,
    overwrite: tool === WRITE_TOOL_NAME,
  };
};

/** 一个已结束的工具块里有过的文件操作。 */
const opsOf = (block: ToolBlock): ToolFileOp[] => {
  const name = block.name;
  if (!name) return [];
  const data = isRecord(block.data) ? block.data : undefined;

  // `REPL` 先判，且不看 `error`：脚本最后抛错（`data.error`）与它内部调用成功的
  // 那几次写是两件事 —— 磁盘上已经落了前几次，产出卡要照实报。
  if (name === REPL_TOOL_NAME) {
    const list = data?.fileOps;
    if (!Array.isArray(list)) return [];
    return list.map(replOp).filter((op): op is ToolFileOp => op !== undefined);
  }

  // `Poll` 带回的是**后台脚本的结算结果**：那次 `REPL` 调用只留下一张
  // `asyncDispatched` 回执（没有 `data.fileOps`），脚本真正碰过的文件在
  // `events[].result.fileOps` 上（宿主侧由 `pollEventDataOf` 组装）。只读
  // `REPL` 块时，交给后台脚本执行的 `Write` / `Edit` 一条都读不到 —— 磁盘上
  // 文件已经改了，产出卡与本对话文件列表却是空的。
  if (name === POLL_TOOL_NAME) {
    const events = data?.events;
    if (!Array.isArray(events)) return [];
    const ops: ToolFileOp[] = [];
    for (const event of events) {
      const list =
        isRecord(event) && isRecord(event.result)
          ? event.result.fileOps
          : undefined;
      if (!Array.isArray(list)) continue;
      for (const raw of list) {
        const op = replOp(raw);
        if (op) ops.push(op);
      }
    }
    return ops;
  }

  // 其它工具的失败结果只带 `error`：它没读到也没写到什么。
  if (data && "error" in data) return [];

  if (name === READ_TOOL_NAME) {
    const path = pathOf(block, data);
    return path ? [{ kind: "read", path, tool: name, overwrite: false }] : [];
  }

  const counts = data && hasLineCounts(data) ? data : undefined;
  const writes =
    name === WRITE_TOOL_NAME || name === EDIT_TOOL_NAME || counts !== undefined;
  if (!writes) return [];
  const path = pathOf(block, data);
  if (!path) return [];
  return [
    {
      kind: "write",
      path,
      tool: name,
      additions: counts?.linesAdded,
      deletions: counts?.linesRemoved,
      overwrite: data ? isOverwrite(block, data) : false,
    },
  ];
};

/**
 * 每个「碰过文件」的工具块一条，按消息与块的自然顺序。
 *
 * 只把 `ops` 有内容、或块名在 {@link WATCHED_BLOCKS} 里的块报出来：前者回答「改了
 * 什么」，后者保证文件面板还能观测到「这一块从跑着变成结束」。
 */
export const collectFileOps = (messages: Message[]): BlockFileOps[] => {
  const out: BlockFileOps[] = [];
  for (const message of messages) {
    for (const block of message.blocks ?? []) {
      if (block.type !== "tool" || !block.name) continue;
      // `REPL` 块不看 `success`：它的 op 各自只收成功的调用（见 `opsOf`），
      // 脚本自己的成败在 `data.ok` 上，与「已经写进磁盘」无关。
      const settled =
        block.stage === "end" &&
        (block.name === REPL_TOOL_NAME ||
          block.name === POLL_TOOL_NAME ||
          block.success !== false);
      const ops = settled ? opsOf(block) : [];
      if (ops.length === 0 && !WATCHED_BLOCKS.has(block.name)) continue;
      out.push({
        messageId: message.id ?? "",
        blockId: block.id,
        blockName: block.name,
        settled,
        ops,
      });
    }
  }
  return out;
};

/** 所有块的文件操作，扁平成一条流（产出卡与文件列表用）。 */
export const collectFileOpList = (messages: Message[]): ToolFileOp[] =>
  collectFileOps(messages).flatMap((block) => block.ops);
